// Customer profile: also called, occasions to remember, sent to / received from, and one History timeline.
// part="top" shows the first three; part="timeline" shows History (it replaces the old Recent Orders list).
// Everyone who can open the profile sees these. Only owner and manager (canManage) get the controls and can edit a slip.
import React, { useState, useMemo } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, Modal, Switch } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import api from '../../services/api';
import SlipForm from './SlipForm';
import { mergeTimeline, timelineDateNote, orderCapNote } from '../../utils/customerTimeline';
import { slipDayText } from '../../utils/slipForm';
import { occasionByKey } from '../../utils/occasions';
import { formatDate } from '../../utils/datetime';
import { appAlert } from '../../utils/alert';
import { bumpActivity } from '../../hooks/useIdleLock';
import { Colors, FontSize, Spacing, BorderRadius, TouchTarget } from '../../constants/theme';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const rupees = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
const occasionName = (o) => (o.occasion === 'other' && o.occasion_label) || (occasionByKey(o.occasion) || {}).label || 'Occasion';
const mmddText = (mmdd) => { const m = /^(\d{2})-(\d{2})$/.exec(mmdd || ''); return m ? `${Number(m[2])} ${MONTHS[Number(m[1]) - 1]}` : ''; };

function Section({ title, children }) {
  return (
    <View style={styles.section}>
      <Text style={styles.sectionTitle} accessibilityRole="header">{title}</Text>
      {children}
    </View>
  );
}

function PersonRow({ p, navigation, extra }) {
  const open = p.customer_id ? () => navigation.navigate('CustomerDetail', { customerId: p.customer_id }) : null;
  const Wrap = open ? TouchableOpacity : View;
  return (
    <Wrap style={styles.row} {...(open ? { onPress: open, accessibilityRole: 'button', accessibilityLabel: `Open ${p.name}` } : {})}>
      <View style={{ flex: 1 }}>
        <Text style={styles.rowTitle}>{p.name || 'No name'}</Text>
        <Text style={styles.rowMeta}>
          {[p.relation, `${p.count} time${p.count === 1 ? '' : 's'}`, extra && p.phone].filter(Boolean).join(' · ')}
        </Text>
        {p.address ? <Text style={styles.rowMeta}>{p.address}</Text> : null}
      </View>
      {open ? <Ionicons name="chevron-forward" size={18} color={Colors.textLight} /> : null}
    </Wrap>
  );
}

export function HistoryStatsLines({ history }) {
  if (!history) return null;
  const st = history.stats || {};
  return (
    <View style={styles.statsLines}>
      {st.last_order ? <Text style={styles.statLine}>Last order: {slipDayText(st.last_order)}</Text> : null}
      {Number(st.slip_amounts) > 0 ? (
        <Text style={styles.mutedLine}>{rupees(st.slip_amounts)} on old slips (not sales)</Text>
      ) : null}
    </View>
  );
}

export default function CustomerHistorySections({ part = 'top', customer, history, canManage, navigation, onChanged }) {
  const [pickName, setPickName] = useState(false);
  const [busy, setBusy] = useState(false);
  const [editSlip, setEditSlip] = useState(null);
  const slips = history ? history.slips : null;
  const rows = useMemo(() => mergeTimeline(customer.orders || [], slips || []), [customer.orders, slips]);
  const [showAll, setShowAll] = useState(false);

  const chooseName = async (name) => {
    if (busy) return;
    setBusy(true);
    try {
      await api.setCustomerMainName(customer.id, name);
      setPickName(false);
      if (onChanged) await onChanged();
    } catch (e) {
      appAlert('Name not changed', e.message || 'Check your connection and try again.');
    } finally { setBusy(false); }
  };
  const toggleShared = async (v) => {
    if (busy) return;
    setBusy(true);
    try {
      await api.setCustomerSharedPhone(customer.id, v);
      if (onChanged) await onChanged();
    } catch (e) {
      appAlert('Not saved', e.message || 'Check your connection and try again.');
    } finally { setBusy(false); }
  };

  if (part === 'timeline') {
    const shown = showAll ? rows : rows.slice(0, 20);
    return (
      <View>
        <Text style={styles.bigTitle} accessibilityRole="header">History</Text>
        {rows.length === 0 ? (
          <View style={styles.empty}><Text style={styles.emptyText}>No orders yet</Text></View>
        ) : shown.map((r) => (r.kind === 'order' ? (
          <TouchableOpacity key={`o${r.id}`} style={styles.card} onPress={() => navigation.navigate('SaleDetail', { saleId: r.id })}
            accessibilityRole="button" accessibilityLabel={`App order ${r.data.sale_number || ''}`}>
            <View style={{ flex: 1 }}>
              <View style={styles.tagRow}>
                <View style={[styles.tag, styles.tagApp]}><Text style={[styles.tagText, { color: Colors.primary }]}>App order</Text></View>
                <Text style={styles.rowTitle}>{r.data.sale_number}</Text>
              </View>
              <Text style={styles.rowMeta}>{formatDate(r.data.created_at)} • {(r.data.order_type || '').replace(/_/g, ' ')}</Text>
              {r.data.order_type === 'delivery' && (r.data.sender_same_as_receiver !== 1 && r.data.sender_same_as_receiver !== true) && (r.data.receiver_name || r.data.receiver_phone) ? (
                <Text style={styles.rowMeta}>To: {r.data.receiver_name || 'Receiver'}{r.data.receiver_phone ? ` • ${r.data.receiver_phone}` : ''}</Text>
              ) : null}
              {r.data.order_type === 'delivery' && r.data.delivery_address ? <Text style={styles.rowMeta} numberOfLines={2}>Address: {r.data.delivery_address}</Text> : null}
            </View>
            <Text style={styles.amount}>{rupees(r.data.grand_total)}</Text>
            <Ionicons name="chevron-forward" size={16} color={Colors.textLight} />
          </TouchableOpacity>
        ) : (
          <SlipRow key={`s${r.id}`} r={r} canManage={canManage} onEdit={() => setEditSlip(r.data)} />
        )))}
        {rows.length > 20 && !showAll ? (
          <TouchableOpacity style={styles.moreBtn} onPress={() => setShowAll(true)} accessibilityRole="button">
            <Text style={styles.moreText}>Show all {rows.length}</Text>
          </TouchableOpacity>
        ) : null}
        {orderCapNote(customer.orders) ? <Text style={styles.mutedLine}>{orderCapNote(customer.orders)}</Text> : null}
        {history && history.slips && history.slips.length >= 100 ? (
          <Text style={styles.mutedLine}>Showing the 100 newest old slips.</Text>
        ) : null}

        <Modal visible={!!editSlip} animationType="slide" onRequestClose={() => setEditSlip(null)}>
          <View style={styles.modalWrap} onTouchStart={bumpActivity}>
            <TouchableOpacity style={styles.modalClose} onPress={() => setEditSlip(null)} accessibilityRole="button" accessibilityLabel="Close without saving">
              <Ionicons name="close" size={24} color={Colors.text} />
              <Text style={styles.modalCloseText}>Close</Text>
            </TouchableOpacity>
            {editSlip ? (
              <SlipForm key={editSlip.id} slip={editSlip} onCancel={() => setEditSlip(null)}
                onDone={async () => { setEditSlip(null); if (onChanged) await onChanged(); }} />
            ) : null}
          </View>
        </Modal>
      </View>
    );
  }

  // part === 'top'
  if (!history) return null;
  const also = history.also_called || [];
  return (
    <View>
      {(also.length > 0 || canManage) ? (
        <Section title="Also called">
          {also.length === 0 ? <Text style={styles.mutedLine}>No other names yet.</Text> : also.map((a) => (
            <Text key={a.name} style={styles.rowTitle}>{a.name} <Text style={styles.rowMeta}>· {a.count} time{a.count === 1 ? '' : 's'}</Text></Text>
          ))}
          {canManage ? (
            <View style={{ marginTop: Spacing.sm }}>
              {also.length > 0 ? (
                <TouchableOpacity style={styles.btn} onPress={() => setPickName((v) => !v)} accessibilityRole="button" accessibilityLabel="Change main name">
                  <Text style={styles.btnText}>Change main name</Text>
                </TouchableOpacity>
              ) : null}
              {pickName ? (
                <View style={styles.pickBox}>
                  <Text style={styles.rowMeta}>Pick the name to show everywhere:</Text>
                  {[customer.name, ...also.map((a) => a.name)].map((n) => (
                    <TouchableOpacity key={n} style={[styles.btn, n === customer.name && styles.btnOn]} disabled={busy || n === customer.name}
                      onPress={() => chooseName(n)} accessibilityRole="button" accessibilityLabel={`Use ${n} as the main name`}>
                      <Text style={[styles.btnText, n === customer.name && { color: Colors.white }]}>{n}{n === customer.name ? '  (now)' : ''}</Text>
                    </TouchableOpacity>
                  ))}
                </View>
              ) : null}
              <View style={styles.switchRow}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.rowTitle}>Shared or family phone</Text>
                  <Text style={styles.rowMeta}>Turn on if different people use this number. Different names will stop going to Needs review.</Text>
                </View>
                <Switch value={!!history.is_shared_phone} onValueChange={toggleShared} disabled={busy} accessibilityLabel="Shared or family phone" />
              </View>
            </View>
          ) : history.is_shared_phone ? <Text style={styles.mutedLine}>This is a shared or family phone number.</Text> : null}
        </Section>
      ) : null}

      {(history.occasions || []).length > 0 ? (
        <Section title="Occasions to remember">
          {history.occasions.map((o, i) => (
            <View key={`${o.occasion}${o.receiver_name}${o.mmdd}${i}`} style={styles.row}>
              <View style={{ flex: 1 }}>
                <Text style={styles.rowTitle}>{occasionName(o)}{o.receiver_name ? ` · ${o.receiver_name}` : ''}</Text>
                <Text style={styles.rowMeta}>{[o.relation, o.mmdd ? mmddText(o.mmdd) : 'Every year', `${o.times} time${o.times === 1 ? '' : 's'}`].filter(Boolean).join(' · ')}</Text>
              </View>
            </View>
          ))}
        </Section>
      ) : null}

      {(history.sent_to || []).length > 0 ? (
        <Section title="Sent to">
          {history.sent_to.map((p, i) => <PersonRow key={`${p.customer_id}${p.name}${i}`} p={p} navigation={navigation} extra />)}
        </Section>
      ) : null}
      {(history.received_from || []).length > 0 ? (
        <Section title="Received from">
          {history.received_from.map((p, i) => <PersonRow key={`${p.customer_id}${p.name}${i}`} p={p} navigation={navigation} />)}
        </Section>
      ) : null}
    </View>
  );
}

function SlipRow({ r, canManage, onEdit }) {
  const s = r.data;
  const note = timelineDateNote(r);
  const received = s.as === 'receiver';
  const day = r.group === 2 ? 'No date' : slipDayText(r.date);
  const who = received ? `From ${s.sender_customer_name || s.sender_name || 'someone'}` : `To ${s.receiver_customer_name || s.receiver_name || 'someone'}`;
  const body = (
    <>
      <View style={{ flex: 1 }}>
        <View style={styles.tagRow}>
          <View style={[styles.tag, styles.tagSlip]}><Text style={styles.tagText}>Old slip</Text></View>
          <Text style={styles.rowTitle}>{day}</Text>
          {note && r.group === 1 ? <Text style={styles.rowMeta}>(Year unknown)</Text> : null}
        </View>
        <Text style={styles.rowMeta}>{who}{s.occasion ? ` · ${occasionName(s)}` : ''}</Text>
        {s.items_text ? <Text style={styles.rowMeta}>{s.items_text}</Text> : null}
        {s.card_message ? <Text style={styles.rowMeta}>Card: {s.card_message}</Text> : null}
        {s.address ? <Text style={styles.rowMeta} numberOfLines={2}>Address: {s.address}</Text> : null}
      </View>
      {s.amount != null && Number(s.amount) > 0 ? <Text style={styles.amountMuted}>{rupees(s.amount)}</Text> : null}
      {canManage ? <Ionicons name="create-outline" size={18} color={Colors.textLight} /> : null}
    </>
  );
  if (!canManage) return <View style={styles.card}>{body}</View>;
  return (
    <TouchableOpacity style={styles.card} onPress={onEdit} accessibilityRole="button" accessibilityLabel={`Old slip, ${day}. Tap to edit.`}>
      {body}
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  section: { marginHorizontal: Spacing.md, marginBottom: Spacing.md, padding: Spacing.md, backgroundColor: Colors.surface, borderRadius: BorderRadius.lg, borderWidth: 1, borderColor: Colors.border },
  sectionTitle: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text, marginBottom: Spacing.sm },
  bigTitle: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text, paddingHorizontal: Spacing.md, marginTop: Spacing.lg, marginBottom: Spacing.sm },
  row: { flexDirection: 'row', alignItems: 'center', minHeight: TouchTarget.minHeight, paddingVertical: Spacing.xs },
  rowTitle: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  rowMeta: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: 2 },
  mutedLine: { fontSize: FontSize.sm, color: Colors.textSecondary, marginVertical: 2 },
  statsLines: { paddingHorizontal: Spacing.md, marginBottom: Spacing.sm },
  statLine: { fontSize: FontSize.sm, color: Colors.text, fontWeight: '600' },
  card: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, backgroundColor: Colors.surface, borderRadius: BorderRadius.lg, padding: Spacing.md, marginHorizontal: Spacing.md, marginBottom: Spacing.xs, borderWidth: 1, borderColor: Colors.border, minHeight: TouchTarget.minHeight },
  tagRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, flexWrap: 'wrap' },
  tag: { paddingHorizontal: Spacing.sm, paddingVertical: 2, borderRadius: BorderRadius.full },
  tagApp: { backgroundColor: Colors.primaryGlow },
  tagSlip: { backgroundColor: Colors.surfaceAlt, borderWidth: 1, borderColor: Colors.border },
  tagText: { fontSize: FontSize.sm, fontWeight: '700', color: Colors.textSecondary },
  amount: { fontSize: FontSize.md, fontWeight: '700', color: Colors.success },
  amountMuted: { fontSize: FontSize.md, fontWeight: '600', color: Colors.textSecondary },
  empty: { alignItems: 'center', padding: Spacing.md, marginHorizontal: Spacing.md, backgroundColor: Colors.surface, borderRadius: BorderRadius.lg, borderWidth: 1, borderColor: Colors.border },
  emptyText: { fontSize: FontSize.md, color: Colors.textSecondary },
  moreBtn: { minHeight: TouchTarget.minHeight, alignItems: 'center', justifyContent: 'center' },
  moreText: { fontSize: FontSize.md, color: Colors.primary, fontWeight: '700' },
  btn: { minHeight: TouchTarget.minHeight, paddingHorizontal: Spacing.md, justifyContent: 'center', borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, backgroundColor: Colors.white, marginTop: Spacing.xs },
  btnOn: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  btnText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  pickBox: { marginTop: Spacing.sm },
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.md, marginTop: Spacing.md },
  modalWrap: { flex: 1, backgroundColor: Colors.background },
  modalClose: { flexDirection: 'row', alignItems: 'center', gap: Spacing.xs, minHeight: TouchTarget.minHeight, paddingHorizontal: Spacing.md, backgroundColor: Colors.surface, borderBottomWidth: 1, borderBottomColor: Colors.border },
  modalCloseText: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text },
});
