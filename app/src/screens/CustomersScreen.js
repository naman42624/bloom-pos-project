import React, { useState, useCallback, useRef, useEffect } from 'react';
import {
  View, Text, StyleSheet, FlatList, TouchableOpacity,
  TextInput, RefreshControl, ActivityIndicator, Modal,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect } from '@react-navigation/native';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';
import CollectDuesSheet from '../components/CollectDuesSheet';
import HubTabs from '../components/customers/HubTabs';
import RemindersTab from '../components/customers/RemindersTab';
import AddSlipsTab from '../components/customers/AddSlipsTab';
import NeedsReview from '../components/customers/NeedsReview';
import InsightsTab from '../components/customers/InsightsTab';
import SlipForm from '../components/customers/SlipForm';
import { OCCASIONS } from '../utils/occasions';
import { slipDayText } from '../utils/slipForm';
import { makeLatest } from '../utils/reminderLoad';
import { bumpActivity } from '../hooks/useIdleLock';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';

const CAN_COLLECT_ROLES = ['owner', 'manager', 'employee', 'counter_staff'];

const LIMIT = 20;
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const LAST_ORDER_OPTIONS = [
  { value: '', label: 'Any time' },
  { value: 'active', label: 'Ordered recently' },
  { value: 'quiet', label: 'Gone quiet' },
  { value: 'app_never', label: 'Never ordered in the app' },
];
const HUB_SORTS = [
  { label: 'Most orders', value: 'orders_desc' },
  { label: 'Last order', value: 'last_order_desc' },
  { label: 'Name (A-Z)', value: 'name_asc' },
];

function FilterChip({ label, on, open, onPress }) {
  return (
    <TouchableOpacity style={[styles.reviewChip, styles.filterChip, on && styles.reviewChipOn]} onPress={onPress} accessibilityRole="button"
      accessibilityState={{ expanded: !!open, selected: !!on }} accessibilityLabel={`${label} filter`}>
      <Text style={[styles.reviewChipText, on && { color: Colors.white }]} numberOfLines={1}>{label}</Text>
      <Ionicons name={open ? 'chevron-up' : 'chevron-down'} size={16} color={on ? Colors.white : Colors.textSecondary} />
    </TouchableOpacity>
  );
}

export default function CustomersScreen({ navigation, route }) {
  const { user, activeLocation } = useAuth();
  const canCollect = CAN_COLLECT_ROLES.includes(user?.role);
  // Only owner and manager get the four tabs; counter staff keep exactly the list below.
  const isOwner = user?.role === 'owner';
  const hasHub = isOwner || user?.role === 'manager';
  const [tab, setTab] = useState(route?.params?.tab || 'customers');
  useEffect(() => {
    if (route?.params?.tab) setTab(route.params.tab);
  }, [route?.params?.tab]);
  // The dashboard's "Collect dues" row always lands on the list.
  useEffect(() => {
    if (route?.params?.dueToken) setTab('customers');
  }, [route?.params?.dueToken]);
  // Opened from the dashboard's "Collect dues": only customers who owe, highest first.
  const dueOnly = !!route?.params?.dueOnly;
  const [customers, setCustomers] = useState([]);
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState(dueOnly ? 'due_desc' : 'name_asc');
  const [hasDue, setHasDue] = useState(dueOnly);
  const [collectFor, setCollectFor] = useState(null);
  const [showFilters, setShowFilters] = useState(false);
  // Needs review (owner and manager only): the chip number and the screen it opens.
  const [reviewCount, setReviewCount] = useState(0);
  const [reviewOpen, setReviewOpen] = useState(false);
  // Owner/manager filters: occasion, month, last order. 'open' is which option list is showing.
  const [hubFilters, setHubFilters] = useState({ occasion: '', month: '', last_order: '' });
  const hubFiltersRef = useRef({ occasion: '', month: '', last_order: '' });
  const [openFilter, setOpenFilter] = useState(null);
  const [unlinked, setUnlinked] = useState([]);
  const [editSlip, setEditSlip] = useState(null);
  const unlinkedLatest = useRef(makeLatest()).current;
  const reqRef = useRef(0);
  const [addVisited, setAddVisited] = useState(tab === 'add');
  useEffect(() => { if (tab === 'add') setAddVisited(true); }, [tab]);
  const loadReviewCount = useCallback(async () => {
    if (!hasHub) return;
    try { setReviewCount(Number(((await api.getSlipReviewCount()).data || {}).total) || 0); } catch (e) { /* the chip keeps its last number */ }
  }, [hasHub]);
  useFocusEffect(useCallback(() => { loadReviewCount(); }, [loadReviewCount]));

  // ─── UI state (only for rendering) ───────────────────────────────────────
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);

  // ─── Pagination state lives entirely in refs ──────────────────────────────
  // Refs are synchronous — no stale closure bugs, no async batch delays.
  const pageRef = useRef(1);
  const hasMoreRef = useRef(false);
  const isFetchingRef = useRef(false);

  // Keep the latest filter values in refs so loadMore can read them without
  // capturing a stale closure.
  const searchRef = useRef('');
  const sortRef = useRef(dueOnly ? 'due_desc' : 'name_asc');
  const hasDueRef = useRef(dueOnly);

  // The dashboard opened this list again while it was already open: apply the
  // row that was tapped ("Collect dues" = owes money, highest first; "Customers" = everyone).
  useEffect(() => {
    if (!route?.params?.dueToken) return;
    const d = !!route.params.dueOnly;
    setHasDue(d); hasDueRef.current = d;
    const nextSort = d ? 'due_desc' : 'name_asc';
    setSort(nextSort); sortRef.current = nextSort;
  }, [route?.params?.dueToken]);

  // ─── Core fetch ───────────────────────────────────────────────────────────
  const fetchCustomers = useCallback(async (opts = {}) => {
    const {
      page = 1,
      reset = false,
      q = searchRef.current,
      s = sortRef.current,
      d = hasDueRef.current,
    } = opts;

    // Atomic lock: set synchronously before any await
    isFetchingRef.current = true;
    // Only the newest request may change the screen: a slow older answer must not overwrite a newer search or filter.
    const myReq = ++reqRef.current;

    try {
      const params = { limit: LIMIT, offset: (page - 1) * LIMIT, sort: s };
      if (q) params.search = q;
      if (d) params.has_due = 'true';
      if (hasHub) {
        if (q) params.deep = '1';
        const hf = hubFiltersRef.current;
        if (hf.occasion) params.occasion = hf.occasion;
        if (hf.month) params.month = hf.month;
        if (hf.last_order) params.last_order = hf.last_order;
      }

      const res = await api.getCustomers(params);
      if (myReq !== reqRef.current) return;
      const list = res.data || [];

      const more = list.length >= LIMIT;
      hasMoreRef.current = more;
      pageRef.current = page;

      setCustomers(prev => reset ? list : [...prev, ...list]);
      setHasMore(more);
    } catch (err) {
      console.error('[CustomersScreen] fetchCustomers error:', err);
    } finally {
      if (myReq === reqRef.current) {
        isFetchingRef.current = false;
        setLoading(false);
        setRefreshing(false);
        setLoadingMore(false);
      }
    }
  }, [hasHub]);

  // ─── Load next page ───────────────────────────────────────────────────────
  const loadMore = useCallback(() => {
    // All checks against refs — always current, never stale
    if (!hasMoreRef.current || isFetchingRef.current) return;

    setLoadingMore(true);
    fetchCustomers({ page: pageRef.current + 1, reset: false });
  }, [fetchCustomers]);

  // ─── Initial load & re-load on focus ─────────────────────────────────────
  useFocusEffect(
    useCallback(() => {
      setLoading(true);
      fetchCustomers({ page: 1, reset: true });
    }, [fetchCustomers, search, sort, hasDue])
  );

  // ─── Search ───────────────────────────────────────────────────────────────
  const handleSearch = useCallback((text) => {
    setSearch(text);
    searchRef.current = text;
    setLoading(true);
    fetchCustomers({ page: 1, reset: true, q: text });
  }, [fetchCustomers]);

  // ─── Sort ─────────────────────────────────────────────────────────────────
  const handleSortChange = useCallback((newSort) => {
    setSort(newSort);
    sortRef.current = newSort;
    setLoading(true);
    fetchCustomers({ page: 1, reset: true, s: newSort });
  }, [fetchCustomers]);

  // Old slips with no phone number that match the words typed. They have no profile, so tapping one edits the slip.
  const loadUnlinked = useCallback(async (text) => {
    const id = unlinkedLatest.next();
    try {
      const res = await api.getUnlinkedSlips(text);
      if (unlinkedLatest.isCurrent(id)) setUnlinked(res.data || []);
    } catch (e) { if (unlinkedLatest.isCurrent(id)) setUnlinked([]); }
  }, [unlinkedLatest]);
  useEffect(() => {
    if (!hasHub) return undefined;
    const text = search.trim();
    if (text.length < 2) { unlinkedLatest.next(); setUnlinked([]); return undefined; }
    const t = setTimeout(() => loadUnlinked(text), 300);
    return () => clearTimeout(t);
  }, [search, hasHub, loadUnlinked, unlinkedLatest]);

  const handleHubFilter = useCallback((key, value) => {
    const next = { ...hubFiltersRef.current, [key]: value };
    hubFiltersRef.current = next;
    setHubFilters(next);
    setOpenFilter(null);
    setLoading(true);
    fetchCustomers({ page: 1, reset: true });
  }, [fetchCustomers]);

  // ─── Filter ───────────────────────────────────────────────────────────────
  const handleFilterChange = useCallback((newHasDue) => {
    setHasDue(newHasDue);
    hasDueRef.current = newHasDue;
    setLoading(true);
    fetchCustomers({ page: 1, reset: true, d: newHasDue });
  }, [fetchCustomers]);

  // ─── Render ───────────────────────────────────────────────────────────────
  const renderCustomer = ({ item }) => (
    <TouchableOpacity
      style={styles.card}
      onPress={() => navigation.navigate('CustomerDetail', { customerId: item.id })}
      activeOpacity={0.7}
    >
      <View style={styles.avatar}>
        <Text style={styles.avatarText}>{(item.name || '?')[0].toUpperCase()}</Text>
      </View>
      <View style={styles.info}>
        <Text style={styles.name} numberOfLines={1}>{item.name}</Text>
        <Text style={styles.phone}>{item.phone}</Text>
        <View style={styles.statsRow}>
          {item.last_order_date ? (
            <View style={styles.badge}>
              <Ionicons name="time-outline" size={11} color={Colors.primary} />
              <Text style={styles.badgeText}>Last order {slipDayText(item.last_order_date)}</Text>
            </View>
          ) : null}
          {item.order_count > 0 ? (
            <View style={styles.badge}>
              <Ionicons name="cart" size={11} color={Colors.primary} />
              <Text style={styles.badgeText}>{item.order_count} orders</Text>
            </View>
          ) : null}
          {item.total_spent > 0 ? (
            <View style={styles.badge}>
              <Ionicons name="cash" size={11} color={Colors.success} />
              <Text style={styles.badgeText}>₹{Number(item.total_spent).toFixed(0)}</Text>
            </View>
          ) : null}
          {item.credit_balance > 0 ? (
            <View style={[styles.badge, { backgroundColor: Colors.error + '15' }]}>
              <Ionicons name="alert-circle" size={11} color={Colors.error} />
              <Text style={[styles.badgeText, { color: Colors.error }]}>Due ₹{Number(item.credit_balance).toFixed(0)}</Text>
            </View>
          ) : null}
        </View>
      </View>
      {canCollect && item.id && Number(item.credit_balance) > 0 ? (
        <TouchableOpacity
          style={styles.collectBtn}
          onPress={() => setCollectFor(item)}
          accessibilityRole="button"
          accessibilityLabel={`Collect dues from ${item.name}`}
        >
          <Text style={styles.collectBtnText}>Collect</Text>
        </TouchableOpacity>
      ) : (
        <Ionicons name="chevron-forward" size={18} color={Colors.textLight} />
      )}
    </TouchableOpacity>
  );

  // Footer: shows a spinner while fetching more, or a "Load More" button when
  // there are more items but we are not currently fetching.
  const ListFooter = () => {
    if (loading) return null;
    if (loadingMore) {
      return (
        <View style={styles.footer}>
          <ActivityIndicator color={Colors.primary} />
        </View>
      );
    }
    if (hasMore) {
      return (
        <TouchableOpacity style={styles.loadMoreBtn} onPress={loadMore} activeOpacity={0.7}>
          <Ionicons name="chevron-down" size={16} color={Colors.primary} />
          <Text style={styles.loadMoreText}>Load More</Text>
        </TouchableOpacity>
      );
    }
    if (customers.length > 0) {
      return (
        <View style={styles.footer}>
          <Text style={styles.endText}>All customers loaded</Text>
        </View>
      );
    }
    return null;
  };

  const customersView = (
    <View style={styles.container}>
      {/* Search & Filter Header */}
      <View style={styles.headerContainer}>
        <View style={styles.searchRow}>
          <View style={styles.searchWrap}>
            <Ionicons name="search" size={18} color={Colors.textLight} style={{ marginRight: 6 }} />
            <TextInput
              style={styles.searchInput}
              value={search}
              onChangeText={handleSearch}
              placeholder={hasHub ? 'Search name, phone, address or card message…' : 'Search by name or phone...'}
              placeholderTextColor={Colors.textLight}
            />
            {search.length > 0 ? (
              <TouchableOpacity onPress={() => handleSearch('')}>
                <Ionicons name="close-circle" size={18} color={Colors.textLight} />
              </TouchableOpacity>
            ) : null}
          </View>
          <TouchableOpacity
            style={[styles.filterToggle, showFilters && styles.filterToggleActive, hasDue && !showFilters && styles.filterToggleActiveDue]}
            onPress={() => setShowFilters(!showFilters)}
          >
            <Ionicons name="options-outline" size={20} color={(showFilters || hasDue) ? Colors.primary : Colors.textLight} />
          </TouchableOpacity>
        </View>

        {hasHub ? (
          <View style={styles.hubChips}>
            <FilterChip label={hubFilters.occasion ? (OCCASIONS.find((o) => o.key === hubFilters.occasion) || {}).label : 'Occasion'} on={!!hubFilters.occasion}
              open={openFilter === 'occasion'} onPress={() => setOpenFilter(openFilter === 'occasion' ? null : 'occasion')} />
            <FilterChip label={hubFilters.month ? MONTH_NAMES[Number(hubFilters.month) - 1] : 'Month'} on={!!hubFilters.month}
              open={openFilter === 'month'} onPress={() => setOpenFilter(openFilter === 'month' ? null : 'month')} />
            <FilterChip label={hubFilters.last_order ? LAST_ORDER_OPTIONS.find((o) => o.value === hubFilters.last_order).label : 'Last order'} on={!!hubFilters.last_order}
              open={openFilter === 'last_order'} onPress={() => setOpenFilter(openFilter === 'last_order' ? null : 'last_order')} />
            <TouchableOpacity style={[styles.reviewChip, reviewCount > 0 && styles.reviewChipOn]} onPress={() => setReviewOpen(true)}
              accessibilityRole="button" accessibilityLabel={`Needs review, ${reviewCount}`}>
              <Ionicons name="alert-circle-outline" size={18} color={reviewCount > 0 ? Colors.white : Colors.textSecondary} />
              <Text style={[styles.reviewChipText, reviewCount > 0 && { color: Colors.white }]}>Needs review ({reviewCount})</Text>
            </TouchableOpacity>
          </View>
        ) : null}
        {hasHub && openFilter ? (
          <View style={styles.optionPanel}>
            {(openFilter === 'occasion'
              ? [{ value: '', label: 'Any occasion' }, ...OCCASIONS.map((o) => ({ value: o.key, label: o.label }))]
              : openFilter === 'month'
                ? [{ value: '', label: 'Any month' }, ...MONTH_NAMES.map((m, i) => ({ value: String(i + 1), label: m }))]
                : LAST_ORDER_OPTIONS).map((opt) => {
              const on = hubFilters[openFilter] === opt.value;
              return (
                <TouchableOpacity key={opt.value || 'any'} style={[styles.chip, styles.optChip, on && styles.chipActive]} onPress={() => handleHubFilter(openFilter, opt.value)}
                  accessibilityRole="button" accessibilityState={{ selected: on }}>
                  <Text style={[styles.chipText, on && styles.chipTextActive]}>{opt.label}</Text>
                </TouchableOpacity>
              );
            })}
          </View>
        ) : null}

        {showFilters ? (
          <View style={styles.filtersPanel}>
            <Text style={styles.filterSectionTitle}>Sort By</Text>
            <View style={styles.chipsRow}>
              {[
                ...(hasHub ? HUB_SORTS : [{ label: 'Name (A-Z)', value: 'name_asc' }]),
                { label: 'Highest Spend', value: 'spent_desc' },
                { label: 'Highest Due', value: 'due_desc' },
                { label: 'Recent', value: 'recent_desc' },
              ].map(opt => (
                <TouchableOpacity
                  key={opt.value}
                  style={[styles.chip, sort === opt.value && styles.chipActive]}
                  onPress={() => handleSortChange(opt.value)}
                >
                  <Text style={[styles.chipText, sort === opt.value && styles.chipTextActive]}>{opt.label}</Text>
                </TouchableOpacity>
              ))}
            </View>

            <Text style={[styles.filterSectionTitle, { marginTop: Spacing.sm }]}>Filters</Text>
            <View style={styles.chipsRow}>
              <TouchableOpacity
                style={[styles.chip, hasDue && styles.chipActive]}
                onPress={() => handleFilterChange(!hasDue)}
              >
                <Ionicons name={hasDue ? "checkmark-circle" : "ellipse-outline"} size={14} color={hasDue ? Colors.white : Colors.textLight} style={{ marginRight: 4 }} />
                <Text style={[styles.chipText, hasDue && styles.chipTextActive]}>Has Due Balance</Text>
              </TouchableOpacity>
            </View>
          </View>
        ) : null}
      </View>

      {loading ? (
        <View style={styles.centered}>
          <ActivityIndicator size="large" color={Colors.primary} />
        </View>
      ) : (
        <FlatList
          data={customers}
          keyExtractor={(item, index) => `cust_${item.id || item.phone || index}`}
          renderItem={renderCustomer}
          contentContainerStyle={styles.listContent}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={() => {
                setRefreshing(true);
                fetchCustomers({ page: 1, reset: true });
              }}
              colors={[Colors.primary]}
            />
          }
          ListHeaderComponent={hasHub && unlinked.length > 0 ? (
            <View style={styles.unlinkedBox}>
              <Text style={styles.unlinkedTitle} accessibilityRole="header">Slips without a phone</Text>
              <Text style={styles.unlinkedSub}>Old slips that match your search but are not on any customer yet. Tap one to edit it.</Text>
              {unlinked.map((u) => (
                <TouchableOpacity key={u.id} style={styles.unlinkedRow} onPress={() => setEditSlip(u)} accessibilityRole="button"
                  accessibilityLabel={`Old slip from ${u.sender_name || 'someone'} to ${u.receiver_name || 'someone'}. Tap to edit.`}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.name}>{u.sender_name || 'No sender name'} → {u.receiver_name || 'No receiver name'}</Text>
                    <Text style={styles.phone}>{slipDayText(String(u.slip_date || '').slice(0, 10), 'No date')}{u.occasion ? ` · ${u.occasion.replace(/_/g, ' ')}` : ''}</Text>
                    {u.card_message ? <Text style={styles.phone} numberOfLines={2}>Card: {u.card_message}</Text> : null}
                    {u.address ? <Text style={styles.phone} numberOfLines={2}>{u.address}</Text> : null}
                  </View>
                  <Ionicons name="create-outline" size={18} color={Colors.textLight} />
                </TouchableOpacity>
              ))}
            </View>
          ) : null}
          onEndReached={loadMore}
          onEndReachedThreshold={0.5}
          ListFooterComponent={<ListFooter />}
          ListEmptyComponent={
            <View style={styles.empty}>
              <Ionicons name="people-outline" size={48} color={Colors.textLight} />
              <Text style={styles.emptyText}>{hasDue ? 'Nobody owes the shop anything right now' : 'No customers found'}</Text>
            </View>
          }
        />
      )}
      <CollectDuesSheet
        visible={!!collectFor}
        customer={collectFor}
        locationId={activeLocation?.id}
        onClose={() => setCollectFor(null)}
        onDone={() => {
          setCollectFor(null);
          fetchCustomers({ page: 1, reset: true });
        }}
      />

      <Modal visible={!!editSlip} animationType="slide" onRequestClose={() => setEditSlip(null)}>
        <View style={{ flex: 1, backgroundColor: Colors.background }} onTouchStart={bumpActivity}>
          <TouchableOpacity style={styles.modalClose} onPress={() => setEditSlip(null)} accessibilityRole="button" accessibilityLabel="Close without saving">
            <Ionicons name="close" size={24} color={Colors.text} />
            <Text style={styles.modalCloseText}>Close</Text>
          </TouchableOpacity>
          {editSlip ? (
            <SlipForm key={editSlip.id} slip={editSlip} onCancel={() => setEditSlip(null)}
              onDone={() => { setEditSlip(null); loadUnlinked(search.trim()); loadReviewCount(); fetchCustomers({ page: 1, reset: true }); }} />
          ) : null}
        </View>
      </Modal>

      {/* FAB */}
      <TouchableOpacity style={styles.fab} onPress={() => navigation.navigate('CustomerForm')}>
        <Ionicons name="person-add" size={24} color={Colors.white} />
      </TouchableOpacity>
    </View>
  );

  if (!hasHub) return customersView;
  return (
    <View style={styles.container}>
      <HubTabs tab={tab} onChange={(t) => { setReviewOpen(false); setTab(t); }} />
      {tab === 'reminders' ? <RemindersTab isOwner={isOwner} navigation={navigation} /> : null}
      {tab === 'customers' && reviewOpen ? (
        <NeedsReview navigation={navigation} onChanged={loadReviewCount} onBack={() => { setReviewOpen(false); loadReviewCount(); }} />
      ) : null}
      {tab === 'customers' && !reviewOpen ? customersView : null}
      {/* Kept mounted once opened, so a half-typed slip or import survives a tab switch. */}
      {addVisited ? (
        <View style={tab === 'add' ? { flex: 1 } : { display: 'none' }}>
          <AddSlipsTab active={tab === 'add'} isOwner={isOwner} onChanged={loadReviewCount} onOpenReview={() => { setTab('customers'); setReviewOpen(true); }} />
        </View>
      ) : null}
      {tab === 'insights' ? <InsightsTab navigation={navigation} /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  hubChips: { flexDirection: 'row', flexWrap: 'wrap', paddingHorizontal: Spacing.md, paddingBottom: Spacing.sm, gap: Spacing.sm },
  filterChip: { maxWidth: '100%' },
  optionPanel: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm, paddingHorizontal: Spacing.md, paddingBottom: Spacing.md },
  optChip: { minHeight: 44, justifyContent: 'center', paddingHorizontal: Spacing.md },
  unlinkedBox: { backgroundColor: Colors.surface, borderRadius: BorderRadius.lg, borderWidth: 1, borderColor: Colors.border, padding: Spacing.md, marginBottom: Spacing.md },
  unlinkedTitle: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text },
  unlinkedSub: { fontSize: FontSize.sm, color: Colors.textSecondary, marginBottom: Spacing.sm },
  unlinkedRow: { flexDirection: 'row', alignItems: 'center', minHeight: 56, paddingVertical: Spacing.xs, borderTopWidth: 1, borderTopColor: Colors.border },
  modalClose: { flexDirection: 'row', alignItems: 'center', gap: Spacing.xs, minHeight: 48, paddingHorizontal: Spacing.md, backgroundColor: Colors.surface, borderBottomWidth: 1, borderBottomColor: Colors.border },
  modalCloseText: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text },
  reviewChip: { flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start', gap: 6, minHeight: 48, paddingHorizontal: Spacing.md, borderRadius: BorderRadius.full, borderWidth: 1, borderColor: Colors.border, backgroundColor: Colors.background },
  reviewChipOn: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  reviewChipText: { fontSize: FontSize.sm, fontWeight: '700', color: Colors.textSecondary },
  collectBtn: { minHeight: 44, minWidth: 84, paddingHorizontal: Spacing.md, borderRadius: BorderRadius.md, backgroundColor: Colors.success, alignItems: 'center', justifyContent: 'center', marginLeft: Spacing.sm },
  collectBtnText: { color: Colors.white, fontSize: FontSize.md, fontWeight: '800' },
  container: { flex: 1, backgroundColor: Colors.background },
  centered: { flex: 1, justifyContent: 'center', alignItems: 'center' },
  headerContainer: {
    backgroundColor: Colors.surface, borderBottomWidth: 1, borderBottomColor: Colors.border,
  },
  searchRow: {
    paddingHorizontal: Spacing.md, paddingVertical: Spacing.sm,
    flexDirection: 'row', alignItems: 'center', gap: Spacing.sm,
  },
  searchWrap: {
    flex: 1, flexDirection: 'row', alignItems: 'center',
    backgroundColor: Colors.background, borderRadius: BorderRadius.md,
    paddingHorizontal: Spacing.sm, height: 40,
    borderWidth: 1, borderColor: Colors.border,
  },
  searchInput: { flex: 1, fontSize: FontSize.sm, color: Colors.text },
  filterToggle: {
    width: 40, height: 40, borderRadius: BorderRadius.md,
    backgroundColor: Colors.background, borderWidth: 1, borderColor: Colors.border,
    justifyContent: 'center', alignItems: 'center',
  },
  filterToggleActive: { borderColor: Colors.primary, backgroundColor: Colors.primary + '10' },
  filterToggleActiveDue: { borderColor: Colors.primary },
  filtersPanel: {
    paddingHorizontal: Spacing.md, paddingBottom: Spacing.md,
    borderTopWidth: 1, borderTopColor: Colors.border, paddingTop: Spacing.sm,
  },
  filterSectionTitle: {
    fontSize: FontSize.xs, color: Colors.textLight, fontWeight: '600',
    marginBottom: Spacing.xs, textTransform: 'uppercase',
  },
  chipsRow: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm },
  chip: {
    flexDirection: 'row', alignItems: 'center',
    paddingHorizontal: Spacing.sm, paddingVertical: 6,
    borderRadius: BorderRadius.full, borderWidth: 1, borderColor: Colors.border,
    backgroundColor: Colors.background,
  },
  chipActive: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  chipText: { fontSize: FontSize.sm, color: Colors.textSecondary },
  chipTextActive: { color: Colors.white, fontWeight: '500' },
  listContent: { padding: Spacing.md, paddingBottom: 100 },
  card: {
    flexDirection: 'row', alignItems: 'center',
    backgroundColor: Colors.surface, borderRadius: BorderRadius.lg,
    padding: Spacing.md, gap: Spacing.md,
    marginBottom: Spacing.sm,
    borderWidth: 1, borderColor: Colors.border,
  },
  avatar: {
    width: 44, height: 44, borderRadius: 22,
    backgroundColor: Colors.primary + '15', justifyContent: 'center', alignItems: 'center',
  },
  avatarText: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.primary },
  info: { flex: 1 },
  name: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  phone: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: 2 },
  statsRow: { flexDirection: 'row', gap: Spacing.xs, marginTop: 4, flexWrap: 'wrap' },
  badge: {
    flexDirection: 'row', alignItems: 'center', gap: 3,
    paddingHorizontal: 6, paddingVertical: 2,
    backgroundColor: Colors.primary + '10', borderRadius: BorderRadius.full,
  },
  badgeText: { fontSize: FontSize.xs - 1, color: Colors.primary, fontWeight: '500' },
  footer: { alignItems: 'center', paddingVertical: Spacing.md },
  endText: { fontSize: FontSize.xs, color: Colors.textLight },
  loadMoreBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    gap: Spacing.xs, paddingVertical: Spacing.md,
    marginTop: Spacing.xs,
    borderWidth: 1, borderColor: Colors.primary + '40',
    borderRadius: BorderRadius.md, backgroundColor: Colors.primary + '08',
  },
  loadMoreText: { fontSize: FontSize.sm, color: Colors.primary, fontWeight: '600' },
  empty: { alignItems: 'center', marginTop: 80, gap: Spacing.sm },
  emptyText: { fontSize: FontSize.md, color: Colors.textLight },
  fab: {
    position: 'absolute', bottom: 20, right: 20,
    width: 56, height: 56, borderRadius: 28,
    backgroundColor: Colors.primary, justifyContent: 'center', alignItems: 'center',
    elevation: 5, shadowColor: '#000', shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.25, shadowRadius: 4,
  },
});
