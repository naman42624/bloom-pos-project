import React, { useState, useEffect, useCallback, useRef, useMemo, useLayoutEffect } from 'react';
import { View, Text, StyleSheet, ScrollView, TextInput, Image, TouchableOpacity, Platform, Modal, ActivityIndicator, KeyboardAvoidingView, Pressable, useWindowDimensions } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as ImagePicker from 'expo-image-picker';
import { useFocusEffect, CommonActions } from '@react-navigation/native';

import DateTimePickerModal from '../components/DateTimePickerModal';
import VoiceNoteRecorder from '../components/VoiceNoteRecorder';
import RoutePicker from '../components/RoutePicker';
import SavedAddressChips from '../components/SavedAddressChips';
import AttachmentVoiceRow from '../components/AttachmentVoiceRow';
import { showAlert, appAlert } from '../utils/alert';
import CollectDuesSheet from '../components/CollectDuesSheet';
import OpenRegisterSheet from '../components/OpenRegisterSheet';
import OldDuesCard, { EMPTY_DUES, duesAmountError, takeNowSummary } from '../components/OldDuesCard';
import DiscountApprovalModal from '../components/DiscountApprovalModal';
import api from '../services/api';
import { computeBill, splitInclusive, toPaise } from '../utils/gst';
import useBillSettings from '../hooks/useBillSettings';
import { useAuth } from '../context/AuthContext';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';
import { getShopNow } from '../utils/datetime';
import { bumpActivity } from '../hooks/useIdleLock';
import useSubmitGuard from '../hooks/useSubmitGuard';
import AsyncStorage from '@react-native-async-storage/async-storage';
import SoldByPicker from '../components/SoldByPicker';
import OccasionPicker from '../components/OccasionPicker';
import { occasionPayload, occasionProblem } from '../utils/occasions';
import { VendorFields, AdvanceFields } from '../components/paste/OwnerPasteFields';
import { pasteSaleExtras, pasteValidation, parseAdvance, amountLeft } from '../utils/pasteCheckout';
import { pasteToCheckout } from '../utils/pasteOrder';
import QuickSalePanel from '../components/quickSale/QuickSalePanel';
import ScanAddModal from '../components/scan/ScanAddModal';
import GalleryPickerSheet from '../components/GalleryPickerSheet';
import { galleryLine } from '../utils/galleryLine';
import { canSellGallery } from '../utils/gallery';
import SizeOrPriceSheet from '../components/scan/SizeOrPriceSheet';
import { unlockAudio } from '../components/scan/scanFeedback';
import SavedAsNote from '../components/SavedAsNote';
import {
  blankLine, bomToLineMaterials, productLineFields, buildScannedLine, mergeScannedLine, isBlankLine, formatRupees,
  sheetModeFor,
  buildVariantLine, variantPick,
} from '../utils/scanAddLine';
import StockPicker from '../components/stock/StockPicker';
import { requestToForm } from '../utils/orderRequestPrefill';

// Quick sale | Counter order | Phone & online, remembered on this device
// ('full' is Counter order). Missing or unreadable storage means Counter
// order. Opening a specific order (a draft, a POS cart, a customer) lands on
// Counter order; an approved order request or the Orders "+" lands on Phone &
// online (D44: this replaces the separate Log Order screen).
const CHECKOUT_MODE_KEY = '@petal_checkout_mode';
const FORCE_FULL_PARAMS = ['draftId', 'prefillCart', 'prefillToken', 'prefillCustomer'];
const FORCE_ONLINE_PARAMS = ['prefillRequest', 'newOnlineOrder', 'prefillPaste'];
const opensOnlineOrder = (params) => !!params && FORCE_ONLINE_PARAMS.some((k) => params[k] != null);
const opensSpecificOrder = (params) => !!params
  && (opensOnlineOrder(params) || FORCE_FULL_PARAMS.some((k) => params[k] != null));
// After an order, Sale Details' Done comes back to the mode it was made in
// (returnMode, set by the reset after placing it), whatever is remembered.
const returnModeFor = (params) => (params && ['quick', 'full', 'online'].includes(params.returnMode) ? params.returnMode : null);
const forcedModeFor = (params) => (opensOnlineOrder(params) ? 'online'
  : (opensSpecificOrder(params) ? 'full' : returnModeFor(params)));


// Where the order came from. Starts on Walk-in for every new sale.
const CHANNELS = [
  { key: 'walk_in', label: 'Walk-in', icon: 'walk' },
  { key: 'whatsapp', label: 'WhatsApp', icon: 'logo-whatsapp' },
  { key: 'phone', label: 'Phone', icon: 'call' },
  { key: 'website', label: 'Website', icon: 'globe' },
  { key: 'email', label: 'Email', icon: 'mail' },
];
// Phone & online mode: no Walk-in. An order from a delivery app is "Other app",
// with the app's name typed once and remembered (sales.channel_detail).
const ONLINE_CHANNELS = [
  { key: 'whatsapp', label: 'WhatsApp', icon: 'logo-whatsapp' },
  { key: 'phone', label: 'Phone', icon: 'call' },
  { key: 'website', label: 'Website', icon: 'globe' },
  { key: 'email', label: 'Email', icon: 'mail' },
  { key: 'other_app', label: 'Other app', icon: 'apps' },
];
const KNOWN_CHANNELS = ['walk_in', 'whatsapp', 'phone', 'website', 'email', 'other_app'];
const ONLINE_ORDER_TYPES = ['delivery', 'pickup', 'pre_order'];
const LAST_ONLINE_CHANNEL_KEY = '@petal_last_online_channel';
const LAST_OTHER_APP_KEY = '@petal_last_other_app';

const ORDER_TYPES = [
  { key: 'walk_in', label: 'Walk-in', icon: 'person', color: '#4CAF50' },
  { key: 'pickup', label: 'Pickup', icon: 'bag-handle', color: '#2196F3' },
  { key: 'delivery', label: 'Delivery', icon: 'bicycle', color: '#FF9800' },
  { key: 'pre_order', label: 'Pre-Order', icon: 'calendar', color: Colors.primary },
];

// "✓ Registered customer • 3 orders"; a count that is missing is left out
// rather than shown blank. Dues have their own card; the lifetime total is on
// the customer's profile, not needed at the counter.
function historyLine(kind, who, h) {
  const n = h.order_count == null || h.order_count === '' ? null : Number(h.order_count);
  const parts = [`${kind} ${who}`];
  if (n !== null && Number.isFinite(n)) parts.push(n === 0 ? 'no orders yet' : `${n} order${n === 1 ? '' : 's'}`);
  return parts.join(' • ');
}

const NO_OCCASION = { occasion: null, occasion_label: '', occasion_yearly: false };

export default function QuickCheckoutScreen({ navigation, route }) {
  const { user, settings, activeLocation } = useAuth();
  const billSettings = useBillSettings();
  const timezone = settings?.timezone?.value || 'Asia/Kolkata';
  const { width } = useWindowDimensions();
  const isNarrowMobile = width < 380;

  // Add expense from the checkout header (2026-11-07). Before this, staff
  // had to go Home or open Cash Register and then Expenses. Every role that
  // sees the POS tab may add expenses (server: owner, manager, employee,
  // counter_staff). Opens the add form straight away; back returns here.
  useLayoutEffect(() => {
    navigation.setOptions({
      headerRight: () => (
        <TouchableOpacity
          onPress={() => navigation.navigate('Expenses', { openAdd: true })}
          accessibilityRole="button"
          accessibilityLabel="Add expense"
          hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
          style={styles.headerExpenseBtn}
        >
          <Ionicons name="receipt-outline" size={18} color={Colors.primary} />
          <Text style={styles.headerExpenseText}>Add expense</Text>
        </TouchableOpacity>
      ),
    });
  }, [navigation]);

  // ── Quick sale | Counter order ('full') | Phone & online ('online') ──
  const [checkoutMode, setCheckoutMode] = useState(() => forcedModeFor(route.params));
  const checkoutModeRef = useRef(checkoutMode);
  checkoutModeRef.current = checkoutMode;
  // Last channel / app name used for a phone or online order on this device
  const lastOnlineRef = useRef({ channel: 'whatsapp', app: '' });
  const [quickHelpSignal, setQuickHelpSignal] = useState(0);
  const forcedFullRef = useRef(!!forcedModeFor(route.params));
  // Remembered mode and last online channel / app, read once. Anything that
  // applies Phone & online defaults on arrival waits for this first.
  const prefsLoadedRef = useRef(null);
  if (!prefsLoadedRef.current) {
    prefsLoadedRef.current = (async () => {
      let stored = null; let ch = null; let app = null;
      try {
        [stored, ch, app] = await Promise.all([
          AsyncStorage.getItem(CHECKOUT_MODE_KEY),
          AsyncStorage.getItem(LAST_ONLINE_CHANNEL_KEY),
          AsyncStorage.getItem(LAST_OTHER_APP_KEY),
        ]);
      } catch { /* defaults */ }
      lastOnlineRef.current = {
        channel: ONLINE_CHANNELS.some((c) => c.key === ch) ? ch : 'whatsapp',
        app: (app || '').slice(0, 60),
      };
      return stored;
    })();
  }
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const stored = await prefsLoadedRef.current;
      if (cancelled) return;
      if (forcedFullRef.current) {
        // Back from Done in Phone & online: start on that mode's defaults
        if (returnModeFor(route.params) === 'online' && !opensSpecificOrder(route.params)) applyModeDefaults('online');
        return;
      }
      const m = stored === 'quick' || stored === 'online' ? stored : 'full';
      setCheckoutMode(m);
      if (m === 'online') applyModeDefaults('online');
    })();
    return () => { cancelled = true; };
  }, []);
  useEffect(() => {
    const forced = forcedModeFor(route.params);
    if (forced) {
      forcedFullRef.current = true;
      setCheckoutMode(forced);
    }
  }, [route.params?.draftId, route.params?.prefillCart, route.params?.prefillToken, route.params?.prefillCustomer, route.params?.prefillRequest, route.params?.newOnlineOrder, route.params?.prefillPaste]);
  // 'saving' | 'failed' | null, reported by the quick sale panel. Leaving Quick
  // sale is blocked until every line has saved, so nothing fails out of sight.
  const [quickBusy, setQuickBusy] = useState(null);
  const [modeBlockMsg, setModeBlockMsg] = useState('');
  useEffect(() => { if (!quickBusy) setModeBlockMsg(''); }, [quickBusy]);
  const chooseCheckoutMode = useCallback((m) => {
    if (m !== 'quick' && checkoutMode === 'quick' && quickBusy) {
      setModeBlockMsg(quickBusy === 'saving' ? 'Wait — a sale is still saving' : 'A sale did not save — tap it to try again first');
      return;
    }
    setModeBlockMsg('');
    if (m !== checkoutMode) applyModeDefaults(m);
    setCheckoutMode(m);
    AsyncStorage.setItem(CHECKOUT_MODE_KEY, m).catch(() => {});
  }, [checkoutMode, quickBusy]);


  // Customer
  const [customerName, setCustomerName] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  const [customerAddress, setCustomerAddress] = useState('');

  // Items
  const [items, setItems] = useState([]);
  // Latest items for scan feedback text (the add itself uses a functional setItems).
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const [showScan, setShowScan] = useState(false);

  // Scheduled date/time
  const [scheduledDate, setScheduledDate] = useState('');
  const [scheduledTime, setScheduledTime] = useState('');
  const [datePickerDate, setDatePickerDate] = useState(getShopNow(timezone));
  const [showDatePicker, setShowDatePicker] = useState(false);
  const [showTimePicker, setShowTimePicker] = useState(false);


  // Order type
  const [orderType, setOrderType] = useState('walk_in');
  const [preOrderType, setPreOrderType] = useState('pickup');

  // Location
  const [locations, setLocations] = useState([]);
  const [selectedLocation, setSelectedLocation] = useState(null);
  const [channel, setChannel] = useState('walk_in');
  // channel 'other_app': which app ("Swiggy")
  const [channelDetail, setChannelDetail] = useState('');
  // Approve on an order request: the request this order is for (POST /sales
  // marks it approved). Its 'website' channel is not remembered as the last one.
  const [sourceOrderRequestId, setSourceOrderRequestId] = useState(null);
  const channelFromRequestRef = useRef(false);
  const [showDuesSheet, setShowDuesSheet] = useState(false);
  const [showOpenRegister, setShowOpenRegister] = useState(false);

  // Materials list (for building custom products)
  const [allMaterials, setAllMaterials] = useState([]);

  // Delivery & Sender Info
  const [useCustomerAsSender, setUseCustomerAsSender] = useState(true);
  const [senderSameAsReceiver, setSenderSameAsReceiver] = useState(false);
  const [senderName, setSenderName] = useState('');
  const [senderPhone, setSenderPhone] = useState('');
  const [senderMessage, setSenderMessage] = useState('');
  const [senderAddress, setSenderAddress] = useState('');
  const [receiverName, setReceiverName] = useState('');
  const [receiverPhone, setReceiverPhone] = useState('');
  const [receiverId, setReceiverId] = useState(null);
  const [routeId, setRouteId] = useState(null);
  const [orderNotes, setOrderNotes] = useState('');
  // Business bill: buyer GSTIN printed on the tax invoice (optional)
  const [showBuyerGstin, setShowBuyerGstin] = useState(false);
  const [buyerGstin, setBuyerGstin] = useState('');
  const [buyerLegalName, setBuyerLegalName] = useState('');
  // Voice notes recorded for this order, uploaded after the sale is created (see
  // handlePlaceOrder). Local file URIs only — never carried into a saved draft.
  const [pendingAttachments, setPendingAttachments] = useState([]);
  // Voice notes already uploaded by a saved draft: [{ url, duration_seconds }]. They are
  // attached to the real order by URL when it is placed.
  const [uploadedVoiceNotes, setUploadedVoiceNotes] = useState([]);
  // Which item (by index in `items`) currently has the per-item voice-note modal
  // open, or null. A per-item reference photo already exists (item.image_url via
  // pickImage) — this adds the equivalent for voice notes, using the same
  // sale_attachments mechanism as the order-level notes above.
  const [itemVoiceModalIdx, setItemVoiceModalIdx] = useState(null);

  // Surcharges & Discounts
  const [deliveryCharges, setDeliveryCharges] = useState('');
  const [discountValue, setDiscountValue] = useState('');
  const [discountType, setDiscountType] = useState('fixed'); // 'fixed' or 'percentage'

  // Customer Lookup
  const [customerId, setCustomerId] = useState(null);
  // The name saved for the matched customer, so a different typed name can say "Saved as ..."
  const [matchedCustomerName, setMatchedCustomerName] = useState('');
  const [customerHistory, setCustomerHistory] = useState(null);
  const [customerSuggestions, setCustomerSuggestions] = useState([]);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [customerSearchTarget, setCustomerSearchTarget] = useState('phone');
  const [receiverHistory, setReceiverHistory] = useState(null);
  const [receiverSuggestions, setReceiverSuggestions] = useState([]);
  const [showReceiverSuggestions, setShowReceiverSuggestions] = useState(false);
  const [receiverSearchTarget, setReceiverSearchTarget] = useState('phone');

  // Payment
  const [paymentMethod, setPaymentMethod] = useState('cash'); // Legacy single selection
  const [paymentReference, setPaymentReference] = useState(''); // Legacy single reference
  const [payments, setPayments] = useState([{ method: 'cash', amount: '', reference: '' }]);
  const [enableSplitPayment, setEnableSplitPayment] = useState(false);
  const [paymentMode, setPaymentMode] = useState('pay_now'); // 'pay_now', 'cod', 'credit', 'partial', 'later' (Phone & online: not paid yet), 'open' (Phone & online: the counter or the owner takes it)

  // Pasted WhatsApp order (set by the paste prefill) and the extras that go
  // with it. Owner advance, vendor and "Their order no." are only for a pasted
  // order placed by the owner. Rush is open to any phone or online order.
  const isOwner = user?.role === 'owner';
  const [pasted, setPasted] = useState(false);
  const [rush, setRush] = useState(false);
  const [ownerAdvanceAmount, setOwnerAdvanceAmount] = useState('');
  const [ownerAdvanceMethod, setOwnerAdvanceMethod] = useState('upi');
  const [paidInFull, setPaidInFull] = useState(false);
  const [vendors, setVendors] = useState([]);
  const [vendorId, setVendorId] = useState(null);
  const [vendorName, setVendorName] = useState('');
  const [vendorOrderRef, setVendorOrderRef] = useState('');
  // The owner fields are on screen only for a pasted order in these modes, and only then are they sent.
  const showOwnerPasteFields = isOwner && pasted && checkoutMode === 'online' && ['open', 'later', 'credit'].includes(paymentMode);
  useEffect(() => {
    if (!isOwner || !pasted) return undefined;
    let cancelled = false;
    api.getVendors().then((res) => {
      if (!cancelled) setVendors((res.data || []).filter((v) => v.is_active !== false && v.is_active !== 0));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [isOwner, pasted]);
  // A vendor picked by id (from a paste) gets its name once the list is in.
  useEffect(() => {
    if (!vendorId || vendorName) return;
    const v = vendors.find((x) => Number(x.id) === Number(vendorId));
    if (v) setVendorName(v.name);
  }, [vendorId, vendors]);

  // What each mode starts with. Only the starting values move; anything staff
  // already picked for this order (a pickup, a WhatsApp tag, Credit) stays.
  // Phone & online: delivery, the last online channel, Not paid yet.
  // Counter order: Walk-in channel, Pay Now.
  const applyModeDefaults = useCallback((m) => {
    if (m === 'online') {
      setOrderType((t) => (t === 'walk_in' ? 'delivery' : t));
      setChannel((c) => (c === 'walk_in' ? lastOnlineRef.current.channel : c));
      setChannelDetail((d) => d || lastOnlineRef.current.app);
      setPaymentMode((pm) => (pm === 'pay_now' || pm === 'cod' ? 'later' : pm));
    } else if (m === 'full') {
      setChannel('walk_in');
      setPaymentMode((pm) => (pm === 'later' || pm === 'open' ? 'pay_now' : pm));
      setRush(false);
    }
  }, []);
  const [advanceAmount, setAdvanceAmount] = useState('');

  // Submitting
  const [submitting, setSubmitting] = useState(false);
  const guardSubmit = useSubmitGuard();
  const [soldBy, setSoldBy] = useState(null);
  const [occasion, setOccasion] = useState(NO_OCCASION);
  const [duesCollect, setDuesCollect] = useState(EMPTY_DUES);
  // A different customer means a different dues balance, so added dues are
  // dropped. Dues carry the customer they were added for, so resuming a draft
  // (which sets the same customer back) keeps them.
  useEffect(() => {
    setDuesCollect((d) => (d.enabled && d.customerId === customerId ? d : EMPTY_DUES));
  }, [customerId]);
  // Dues ride along with an order; with the cart emptied there is no order to add them to.
  useEffect(() => { if (items.length === 0) setDuesCollect(EMPTY_DUES); }, [items.length]);
  const [skipAssignment, setSkipAssignment] = useState(true);
  const [submitErrors, setSubmitErrors] = useState([]);
  // A "Please fix" list is about what was on screen at that tap. Once staff
  // change any of it, the old list is stale: clear it (it used to stay up
  // after the problem was already fixed).
  useEffect(() => {
    setSubmitErrors((cur) => (cur.length ? [] : cur));
  }, [items, discountValue, discountType, paymentMethod, payments, enableSplitPayment, paymentMode, advanceAmount, orderType, duesCollect]);
  // Discount above the counter limit: a manager or the owner OKs it with
  // their code + PIN (DiscountApprovalModal). { message, error } while open;
  // the code + PIN ride on the next try only.
  const [discountOk, setDiscountOk] = useState(null);
  const discountOverrideRef = useRef(null);
  const [savingDraft, setSavingDraft] = useState(false);
  const [draftPickerVisible, setDraftPickerVisible] = useState(false);
  const [draftsLoading, setDraftsLoading] = useState(false);
  const [drafts, setDrafts] = useState([]);
  const [activeDraftId, setActiveDraftId] = useState(null);

  // Product search modal
  const [showProductPicker, setShowProductPicker] = useState(false);
  const [products, setProducts] = useState([]);
  const [productSearch, setProductSearch] = useState('');
  const [editingItemIdx, setEditingItemIdx] = useState(null); // which item to add base product to

  // Material search modal
  const [showMaterialPicker, setShowMaterialPicker] = useState(false);
  const [materialSearch, setMaterialSearch] = useState('');
  const [editingMaterialIdx, setEditingMaterialIdx] = useState(null);
  const searchTimer = useRef(null);
  const prefillAppliedRef = useRef(null);
  const [employees, setEmployees] = useState([]);
  const [assignedTo, setAssignedTo] = useState(null);

  useFocusEffect(
    useCallback(() => {
      fetchLocations();
      fetchMaterials();
      fetchEmployees();
    }, [])
  );

  const fetchEmployees = async () => {
    try {
      const res = await api.getUsers();
      const users = res.data?.users || res.data || [];
      setEmployees(users.filter(u => ['owner', 'manager', 'employee', 'counter_staff', 'florist_staff'].includes(u.role)));
    } catch (e) { console.log(e); }
  };

  const fetchLocations = async () => {
    try {
      const res = await api.getLocations();
      const locs = res.data?.locations || res.data || [];
      setLocations(locs);
      // Default to this device's location (as Log Order does), not the first
      // shop in the list; a location passed in by POS still wins (set below).
      const preferred = activeLocation && locs.find((l) => l.id === activeLocation.id);
      if (locs.length > 0) setSelectedLocation((cur) => cur || (preferred ? preferred.id : locs[0].id));
    } catch { }
  };

  const handleNameChange = useCallback((text) => {
    setCustomerName(text);
    setShowSuggestions(false);
    if (senderSameAsReceiver && useCustomerAsSender) {
      setReceiverName(text);
    }

    if (searchTimer.current) clearTimeout(searchTimer.current);
    if (text.length >= 3) {
      searchTimer.current = setTimeout(async () => {
        try {
          const res = await api.customerSearch(text);
          if (res.data && res.data.length > 0) {
            setCustomerSearchTarget('name');
            setCustomerSuggestions(res.data);
            setShowSuggestions(true);
          } else {
            setCustomerSuggestions([]);
            setShowSuggestions(false);
          }
        } catch { /* ignore */ }
      }, 300);
    } else {
      setCustomerSuggestions([]);
    }
  }, [senderSameAsReceiver, useCustomerAsSender]);

  const handlePhoneChange = useCallback((rawText) => {
    const text = rawText.replace(/[^0-9+\-\s()]/g, '');
    setCustomerPhone(text);
    setShowSuggestions(false);
    if (senderSameAsReceiver && useCustomerAsSender) {
      setReceiverPhone(text);
    }

    // Debounced search for autocomplete
    if (searchTimer.current) clearTimeout(searchTimer.current);
    if (text.length >= 3 && text.length < 10) {
      searchTimer.current = setTimeout(async () => {
        try {
          const res = await api.customerSearch(text);
          if (res.data && res.data.length > 0) {
            setCustomerSearchTarget('phone');
            setCustomerSuggestions(res.data);
            setShowSuggestions(true);
          } else {
            setCustomerSuggestions([]);
            setShowSuggestions(false);
          }
        } catch { /* ignore */ }
      }, 300);
    } else {
      setCustomerSuggestions([]);
      if (text.length >= 10) {
        // Enhanced lookup for full number
        api.customerLookupEnhanced(text).then(res => {
          if (res.data) {
            setCustomerHistory(res.data);
            setCustomerId(res.data.is_registered ? res.data.id : null);
            setMatchedCustomerName(res.data.is_registered ? (res.data.name || '') : '');
            if (res.data.name && !customerName) {
              setCustomerName(res.data.name);
            }
            if (senderSameAsReceiver && useCustomerAsSender) {
              setReceiverHistory(res.data);
              setReceiverId(res.data.is_registered ? res.data.id : null);
              if (res.data.name && !receiverName) {
                setReceiverName(res.data.name);
              }
            }
          }
        }).catch(() => { });
      } else {
        setCustomerHistory(null);
        setCustomerId(null);
        setMatchedCustomerName('');
      }
    }
  }, [senderSameAsReceiver, useCustomerAsSender, receiverName, customerName]);

  const selectCustomer = useCallback((c) => {
    setCustomerPhone(c.phone || '');
    setCustomerName(c.name || '');
    if (c.id) { setCustomerId(c.id); setMatchedCustomerName(c.name || ''); }
    if (senderSameAsReceiver && useCustomerAsSender) {
      setReceiverPhone(c.phone || '');
      setReceiverName(c.name || '');
      setReceiverId(c.id || null);
    }
    setShowSuggestions(false);
    setCustomerSuggestions([]);

    if (c.phone && c.phone.length >= 10) {
      api.customerLookupEnhanced(c.phone).then(res => {
        if (res.data) {
          setCustomerHistory(res.data);
          if (senderSameAsReceiver && useCustomerAsSender) {
             setReceiverHistory(res.data);
          }
        }
      }).catch(() => {});
    } else if (c.credit_balance !== undefined) {
      // Fallback if not 10 digits but has data from search
      setCustomerHistory({ ...c, order_count: 0 });
    }
  }, [senderSameAsReceiver, useCustomerAsSender]);

  const handleReceiverNameChange = useCallback((text) => {
    setReceiverName(text);
    setShowReceiverSuggestions(false);

    if (searchTimer.current) clearTimeout(searchTimer.current);
    if (text.length >= 3) {
      searchTimer.current = setTimeout(async () => {
        try {
          const res = await api.customerSearch(text);
          if (res.data && res.data.length > 0) {
            setReceiverSearchTarget('name');
            setReceiverSuggestions(res.data);
            setShowReceiverSuggestions(true);
          } else {
            setReceiverSuggestions([]);
            setShowReceiverSuggestions(false);
          }
        } catch { }
      }, 300);
    } else {
      setReceiverSuggestions([]);
    }
  }, []);

  const handleReceiverPhoneChange = useCallback((rawText) => {
    const text = rawText.replace(/[^0-9+\-\s()]/g, '');
    setReceiverPhone(text);
    setShowReceiverSuggestions(false);

    if (searchTimer.current) clearTimeout(searchTimer.current);
    if (text.length >= 3 && text.length < 10) {
      searchTimer.current = setTimeout(async () => {
        try {
          const res = await api.customerSearch(text);
          if (res.data && res.data.length > 0) {
            setReceiverSearchTarget('phone');
            setReceiverSuggestions(res.data);
            setShowReceiverSuggestions(true);
          } else {
            setReceiverSuggestions([]);
            setShowReceiverSuggestions(false);
          }
        } catch { }
      }, 300);
    } else {
      setReceiverSuggestions([]);
      if (text.length >= 10) {
        api.customerLookupEnhanced(text).then(res => {
          if (res.data) {
            setReceiverHistory(res.data);
            setReceiverId(res.data.is_registered ? res.data.id : null);
            if (res.data.name && !receiverName) {
              setReceiverName(res.data.name);
            }
          }
        }).catch(() => { });
      } else {
        setReceiverHistory(null);
        if (!senderSameAsReceiver) setReceiverId(null);
      }
    }
  }, [receiverName, senderSameAsReceiver]);

  const selectReceiver = useCallback((c) => {
    setReceiverPhone(c.phone || '');
    setReceiverName(c.name || '');
    setReceiverId(c.id || null);
    setShowReceiverSuggestions(false);
    setReceiverSuggestions([]);
  }, []);

  useEffect(() => {
    if (senderSameAsReceiver) {
      const senderNameFinal = (useCustomerAsSender ? customerName : senderName) || '';
      const senderPhoneFinal = (useCustomerAsSender ? customerPhone : senderPhone) || '';
      setReceiverName(senderNameFinal);
      setReceiverPhone(senderPhoneFinal);
      setReceiverId(useCustomerAsSender ? (customerId || null) : null);
      setReceiverHistory(useCustomerAsSender ? customerHistory : null);
      if (!customerAddress && senderAddress) setCustomerAddress(senderAddress);
    }
  }, [senderSameAsReceiver, useCustomerAsSender, customerName, customerPhone, senderName, senderPhone, customerId, customerHistory, customerAddress, senderAddress]);

  const checkRegisterStatus = async (locId) => {
    if (!locId) return false;
    try {
      const res = await api.getRegisterStatus(locId);
      return res.isOpen === true;
    } catch { return false; }
  };

  const fetchMaterials = async () => {
    try {
      const res = await api.getMaterials({});
      setAllMaterials(res.data || []);
    } catch { }
  };

  const fetchProducts = async (q) => {
    try {
      const params = { search: q || '', is_active: 1 };
      if (selectedLocation) params.location_id = selectedLocation;
      const res = await api.getProducts(params);
      setProducts(res.data || []);
    } catch { }
  };

  const mapPosCartItemToQuickItem = useCallback((cartItem) => {
    const isMaterialOnly = !!cartItem?.material_id && !cartItem?.product_id;
    const taxRate = cartItem?.tax_rate ?? cartItem?.tax_percentage ?? null;
    return {
      name: cartItem?.product_name || '',
      baseProduct: cartItem?.product_id ? {
        id: cartItem.product_id,
        name: cartItem.product_name || '',
        sku: cartItem.product_sku || '',
        selling_price: Number(cartItem.unit_price || 0),
        tax_percentage: Number(taxRate || 0),
        image_url: cartItem.image_url || '',
        ready_qty: Number(cartItem.stock_quantity || 0),
        stock_quantity: Number(cartItem.stock_quantity || 0),
      } : null,
      tax_rate: taxRate,
      tax_percentage: taxRate,
      baseMaterial: isMaterialOnly ? {
        id: cartItem.material_id,
        name: cartItem.product_name || '',
        sku: cartItem.product_sku || '',
      } : null,
      materials: Array.isArray(cartItem?.custom_materials)
        ? cartItem.custom_materials.map((m) => ({
          material_id: m.material_id,
          name: m.name || '',
          qty: String(m.qty_per_unit || m.qty || 1),
        }))
        : [],
      price: String(cartItem?.unit_price ?? 0),
      quantity: String(cartItem?.quantity ?? 1),
      special_instructions: cartItem?.special_instructions || '',
      image_url: cartItem?.image_url || '',
      fulfill_from_stock: !!cartItem?.fulfill_from_stock,
    };
  }, []);

  useEffect(() => {
    const prefillToken = route.params?.prefillToken;
    const prefillCart = route.params?.prefillCart;
    if (!prefillToken || prefillAppliedRef.current === prefillToken) return;
    if (!Array.isArray(prefillCart) || prefillCart.length === 0) return;

    prefillAppliedRef.current = prefillToken;

    const hydratePrefillItems = async () => {
      const normalized = prefillCart.map(mapPosCartItemToQuickItem);
      const enriched = await Promise.all(
        normalized.map(async (item) => {
          if (!item.baseProduct?.id) return item;
          if (Array.isArray(item.materials) && item.materials.length > 0) return item;

          try {
            const bomRes = await api.getProductMaterials(item.baseProduct.id);
            const bom = (bomRes.data || []).map((m) => ({
              material_id: m.material_id,
              name: m.material_name || m.name,
              qty: String(m.quantity || 1),
            }));
            return { ...item, materials: bom };
          } catch {
            return item;
          }
        })
      );

      setItems(enriched);
    };

    hydratePrefillItems();
    if (route.params?.locationId) setSelectedLocation(route.params.locationId);
    if (route.params?.orderType) {
      setOrderType(route.params.orderType);
      setSkipAssignment(route.params.orderType === 'walk_in');
    }
    setActiveDraftId(null);

    navigation.setParams({
      prefillCart: undefined,
      locationId: undefined,
      orderType: undefined,
      prefillToken: undefined,
    });
  }, [
    route.params?.prefillToken,
    route.params?.prefillCart,
    route.params?.locationId,
    route.params?.orderType,
    mapPosCartItemToQuickItem,
    navigation,
  ]);

  // Add a blank custom item
  const addItem = () => {
    setItems((prev) => [...prev, blankLine()]);
  };

  // "From gallery": a design becomes a line with no price yet. A lone empty
  // line is replaced rather than left sitting above it.
  const [showGalleryPicker, setShowGalleryPicker] = useState(false);
  const addGalleryDesign = (design) => {
    setShowGalleryPicker(false);
    setItems((prev) => {
      const line = galleryLine(blankLine, design);
      return prev.length === 1 && isBlankLine(prev[0]) ? [line] : [...prev, line];
    });
  };

  // Add from existing product (product picker, also Scan's "Find by name").
  // The full product is loaded first (GET /products/:id carries the BOM and
  // the sizes). A product with sizes or a typed price asks the same question
  // Scan asks (SizeOrPriceSheet) and its line is built exactly like a scanned
  // one (utils/scanAddLine.buildScannedLine); a plain product keeps the
  // picker's merge (productLineFields onto the line being edited).
  const pickingRef = useRef(false); // a second tap on a product before the first is placed
  const sheetCommitRef = useRef(false); // a second tap on a size / Add to order
  const [pickSheet, setPickSheet] = useState(null); // { product, mode, idx, materials }

  const loadFullProduct = async (id) => {
    const res = await api.getProduct(id);
    const full = res && res.data;
    if (!full) throw new Error('not found');
    let materials = null;
    if (Array.isArray(full.materials)) {
      materials = bomToLineMaterials(full.materials);
    } else {
      try {
        const bomRes = await api.getProductMaterials(full.id);
        materials = bomToLineMaterials(bomRes.data);
      } catch { materials = null; }
    }
    return { full, materials };
  };

  const addFromProduct = async (product, idx) => {
    if (pickingRef.current || pickSheet) return;
    pickingRef.current = true;
    try {
      let loaded;
      try {
        loaded = await loadFullProduct(product.id);
      } catch {
        showAlert('Could not add this item', 'Check the connection and tap the item again.');
        return;
      }
      const { full, materials } = loaded;
      const mode = sheetModeFor(full);
      setShowProductPicker(false);
      if (mode) {
        sheetCommitRef.current = false;
        // iOS cannot open a Modal while another one is still closing.
        setTimeout(() => setPickSheet({ product: full, mode, idx, materials }), Platform.OS === 'ios' ? 450 : 0);
        return;
      }
      const fields = productLineFields(full, { materials, locationId: selectedLocation });
      setItems((prev) => {
        const updated = [...prev];
        updated[idx] = { ...(updated[idx] || blankLine()), ...fields };
        return updated;
      });
    } finally {
      pickingRef.current = false;
    }
  };

  // Size picked / price typed for the line the picker was filling. What the
  // person already typed on that line (quantity, note, photo, voice notes) stays.
  const commitPickSheet = ({ option = null, price = null } = {}) => {
    if (sheetCommitRef.current || !pickSheet) return;
    sheetCommitRef.current = true;
    const { product, idx, materials } = pickSheet;
    const line = buildScannedLine(product, { option, price, materials: materials || [], locationId: selectedLocation });
    setItems((prev) => {
      const updated = [...prev];
      const existing = updated[idx] || {};
      const kept = {};
      ['quantity', 'special_instructions', 'image_url', 'pendingAttachments'].forEach((k) => {
        if (existing[k] != null && existing[k] !== '') kept[k] = existing[k];
      });
      updated[idx] = { ...line, ...kept };
      return updated;
    });
    setPickSheet(null);
  };

  // Cancel adds nothing. The blank line the picker was filling goes away when
  // it is still blank (and is not the only line in the order).
  const cancelPickSheet = () => {
    const idx = pickSheet ? pickSheet.idx : null;
    setPickSheet(null);
    if (idx == null) return;
    setItems((prev) => (prev.length > 1 && isBlankLine(prev[idx]) ? prev.filter((_, i) => i !== idx) : prev));
  };

  // ── Scan to add ──
  // One location for the scan call (one-off sold check) and the line's stock check.
  const scanLocationId = selectedLocation || activeLocation?.id || null;
  const openScan = () => {
    unlockAudio(); // iPhone: the accept beep needs this tap to be allowed
    setShowScan(true);
  };

  // A stock kind (stock PR 3): one line at the kind's price; the same kind
  // scanned again adds 1. The server takes it off the kind's count.
  const addKindLine = (kind) => {
    const line = buildVariantLine({
      ...kind,
      tax_percentage: kind.tax_percentage ?? billSettings.default_rate ?? 0,
    });
    const preview = mergeScannedLine(itemsRef.current, line);
    setItems((prev) => mergeScannedLine(prev, line).items);
    if (preview.result === 'merged') return `${line.name}: now ${preview.items[preview.index].quantity}`;
    return `Added ${line.name}, ${formatRupees(line.price)}`;
  };
  const [showStockPicker, setShowStockPicker] = useState(false);
  const pickFromStock = (row) => {
    setShowStockPicker(false);
    addKindLine(variantPick(row));
  };

  // Called by ScanAddModal for each accepted item. The scan answer is
  // selling-only, so the full product is loaded for tax and stock, exactly as
  // the picker path has it.
  const handleScanAdd = async ({ product, option, price }) => {
    if (product && product.kind === 'variant') return addKindLine(product);
    let full;
    try {
      const res = await api.getProduct(product.id);
      full = res && res.data;
    } catch (e) {
      full = null;
    }
    if (!full) throw new Error('Could not load this item. Check the connection and scan it again.');
    let materials = [];
    if (Array.isArray(full.materials)) {
      materials = bomToLineMaterials(full.materials); // GET /products/:id already carries the BOM
    } else {
      try {
        const bomRes = await api.getProductMaterials(full.id);
        materials = bomToLineMaterials(bomRes.data);
      } catch { materials = []; }
    }
    const line = buildScannedLine(full, { option, price, materials, locationId: scanLocationId });
    const preview = mergeScannedLine(itemsRef.current, line);
    if (preview.result === 'already_in_order') {
      throw new Error(`${full.name} is already in this order. There is only one of it.`);
    }
    setItems((prev) => mergeScannedLine(prev, line).items);
    if (preview.result === 'merged') {
      return `${line.name}: now ${preview.items[preview.index].quantity}`;
    }
    return `Added ${line.name}, ${formatRupees(line.price)}`;
  };

  // "Find by name" in the scanner: close the camera, open the product picker
  // for a fresh line (re-using an empty last line if there is one).
  const findByNameFromScan = () => {
    setShowScan(false);
    const list = itemsRef.current;
    const last = list.length ? list[list.length - 1] : null;
    let idx;
    if (last && isBlankLine(last)) {
      idx = list.length - 1;
    } else {
      idx = list.length;
      setItems((prev) => [...prev, blankLine()]);
    }
    setEditingItemIdx(idx);
    setProductSearch('');
    fetchProducts('');
    // iOS cannot open a Modal while another one is still closing.
    setTimeout(() => setShowProductPicker(true), Platform.OS === 'ios' ? 450 : 0);
  };

  const updateItem = (idx, field, value) => {
    setItems(items.map((it, i) => i === idx ? { ...it, [field]: value } : it));
  };

  const removeItem = (idx) => {
    setItems(items.filter((_, i) => i !== idx));
  };

  const addItemVoiceNote = (idx, uri, durationSeconds) => {
    const existing = items[idx]?.pendingAttachments || [];
    updateItem(idx, 'pendingAttachments', [...existing, { uri, type: 'voice_note', durationSeconds }]);
    setItemVoiceModalIdx(null);
  };

  const clearItemVoiceNotes = (idx) => updateItem(idx, 'pendingAttachments', []);

  // Material management for an item
  const addMaterialToItem = (itemIdx) => {
    const updated = [...items];
    updated[itemIdx].materials = [...updated[itemIdx].materials, { material_id: null, name: '', qty: '1' }];
    setItems(updated);
  };

  const updateItemMaterial = (itemIdx, matIdx, field, value) => {
    const updated = [...items];
    updated[itemIdx].materials = updated[itemIdx].materials.map((m, mi) =>
      mi === matIdx ? { ...m, [field]: value } : m
    );
    setItems(updated);
  };

  const selectMaterialForItem = (itemIdx, matIdx, material) => {
    const updated = [...items];
    updated[itemIdx].materials = updated[itemIdx].materials.map((m, mi) =>
      mi === matIdx ? { ...m, material_id: material.id, name: material.name } : m
    );
    setItems(updated);
  };

  const openMaterialPicker = (itemIdx, matIdx) => {
    setEditingItemIdx(itemIdx);
    setEditingMaterialIdx(matIdx);
    setMaterialSearch('');
    setShowMaterialPicker(true);
  };

  const removeMaterialFromItem = (itemIdx, matIdx) => {
    const updated = [...items];
    updated[itemIdx].materials = updated[itemIdx].materials.filter((_, mi) => mi !== matIdx);
    setItems(updated);
  };

  const resolveItemTaxRate = useCallback((item) => {
    const explicitTax = item?.tax_rate ?? item?.tax_percentage;
    if (explicitTax !== undefined && explicitTax !== null && explicitTax !== '') {
      return Math.max(0, parseFloat(explicitTax) || 0);
    }
    return Math.max(0, parseFloat(item?.baseProduct?.tax_percentage) || 0);
  }, []);

  // HSN shown and sent for a line: typed here, else the product's, else the
  // owner's default for custom items
  const resolveItemHsn = (item) => (item.hsn_code != null ? item.hsn_code : (item.baseProduct?.hsn_code || billSettings.default_hsn || ''));

  // One line before any order discount: shelf price x qty, and the GST inside it
  const getItemGrossTotal = (item) => (parseFloat(item.price) || 0) * (parseInt(item.quantity) || 1);
  const getItemTaxAmount = (item) => splitInclusive(toPaise(getItemGrossTotal(item)), resolveItemTaxRate(item)).taxP / 100;

  // Totals use utils/gst.js, the same file the server uses, so what this
  // screen shows is exactly what the order saves: shelf prices include GST,
  // the discount comes off that price, delivery carries GST at the shop's
  // delivery rate, and the total is rounded when the owner has turned it on.
  const totals = useMemo(() => {
    const needsDel = orderType === 'delivery' || (orderType === 'pre_order' && preOrderType === 'delivery');
    const discVal = parseFloat(discountValue) || 0;
    const bill = computeBill(
      items.map((it) => ({ unitPrice: parseFloat(it.price) || 0, qty: parseInt(it.quantity) || 1, taxRate: resolveItemTaxRate(it) })),
      discVal > 0 ? { type: discountType, value: discVal } : null,
      { amount: needsDel ? (parseFloat(deliveryCharges) || 0) : 0, taxRate: billSettings.delivery_rate },
      { roundOff: !!billSettings.round_off }
    );
    return {
      itemsTotal: bill.itemsGross,
      discountAmount: bill.discount,
      taxTotal: bill.tax,
      delivery: bill.delivery.amountP / 100,
      roundOff: bill.roundOff,
      finalTotal: bill.payable,
      billError: bill.error,
    };
  }, [items, discountValue, discountType, orderType, preOrderType, deliveryCharges, resolveItemTaxRate, billSettings]);

  const needsDelivery = orderType === 'delivery' || (orderType === 'pre_order' && preOrderType === 'delivery');
  // What is still to pay once the owner's advance (or paid in full) is taken off
  const leftToPay = showOwnerPasteFields ? amountLeft(totals.finalTotal, ownerAdvanceAmount, paidInFull) : Number(totals.finalTotal);

  const buildDraftPayload = useCallback(() => ({
    customerName,
    customerPhone,
    customerAddress,
    // pendingAttachments are local device file URIs, so they are dropped here;
    // buildDraftPayloadWithUploads uploads them first and stores their URLs in
    // uploadedVoiceNotes (per item) and voiceNoteUrls (order level).
    items: items.map(({ pendingAttachments, ...rest }) => rest),
    voiceNoteUrls: uploadedVoiceNotes,
    routeId,
    scheduledDate,
    scheduledTime,
    orderType,
    channel,
    preOrderType,
    selectedLocation,
    useCustomerAsSender,
    senderSameAsReceiver,
    senderName,
    senderPhone,
    senderMessage,
    senderAddress,
    receiverName,
    receiverPhone,
    receiverId,
    orderNotes,
    deliveryCharges,
    discountValue,
    discountType,
    customerId,
    paymentMethod,
    paymentReference,
    payments,
    enableSplitPayment,
    paymentMode,
    advanceAmount,
    skipAssignment,
    assignedTo,
    duesCollect,
    channelDetail,
    sourceOrderRequestId,
    occasion,
    // Only the pasted flag and rush ride in a draft. The owner advance, paid in full and vendor
    // never do: a draft can be opened by other staff.
    pasted,
    rush,
  }), [
    routeId,
    uploadedVoiceNotes,
    customerName,
    customerPhone,
    customerAddress,
    items,
    scheduledDate,
    scheduledTime,
    orderType,
    channel,
    preOrderType,
    selectedLocation,
    useCustomerAsSender,
    senderSameAsReceiver,
    senderName,
    senderPhone,
    senderMessage,
    senderAddress,
    receiverName,
    receiverPhone,
    receiverId,
    orderNotes,
    deliveryCharges,
    discountValue,
    discountType,
    customerId,
    paymentMethod,
    paymentReference,
    payments,
    enableSplitPayment,
    paymentMode,
    advanceAmount,
    skipAssignment,
    assignedTo,
    duesCollect,
    channelDetail,
    sourceOrderRequestId,
    occasion,
    pasted,
    rush,
  ]);

  const applyDraftPayload = useCallback((payload, draftId = null) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    setCustomerName(p.customerName || '');
    setCustomerPhone(p.customerPhone || '');
    setCustomerAddress(p.customerAddress || '');
    setItems(Array.isArray(p.items) ? p.items : []);
    setScheduledDate(p.scheduledDate || '');
    setScheduledTime(p.scheduledTime || '');
    setOrderType(p.orderType || 'walk_in');
    const draftChannel = KNOWN_CHANNELS.includes(p.channel) ? p.channel : 'walk_in';
    setChannel(draftChannel);
    setChannelDetail(p.channelDetail || '');
    setSourceOrderRequestId(p.sourceOrderRequestId || null);
    setOccasion(p.occasion && p.occasion.occasion ? { ...NO_OCCASION, ...p.occasion } : NO_OCCASION);
    setPasted(!!p.pasted);
    setRush(!!p.rush);
    setOwnerAdvanceAmount('');
    setOwnerAdvanceMethod('upi');
    setPaidInFull(false);
    setVendorId(null);
    setVendorName('');
    setVendorOrderRef('');
    // A phone / online order comes back in Phone & online
    if (draftChannel !== 'walk_in' || p.paymentMode === 'later' || p.paymentMode === 'open') setCheckoutMode('online');
    setPreOrderType(p.preOrderType || 'pickup');
    setSelectedLocation(p.selectedLocation || null);
    setUseCustomerAsSender(p.useCustomerAsSender !== false);
    setSenderSameAsReceiver(!!p.senderSameAsReceiver);
    setSenderName(p.senderName || '');
    setSenderPhone(p.senderPhone || '');
    setSenderMessage(p.senderMessage || '');
    setSenderAddress(p.senderAddress || '');
    setReceiverName(p.receiverName || '');
    setReceiverPhone(p.receiverPhone || '');
    setReceiverId(p.receiverId || null);
    setRouteId(p.routeId || null);
    setOrderNotes(p.orderNotes || '');
    setDeliveryCharges(p.deliveryCharges || '');
    setDiscountValue(p.discountValue || '');
    setDiscountType(p.discountType || 'fixed');
    setCustomerId(p.customerId || null);
    setMatchedCustomerName('');
    setPaymentMethod(p.paymentMethod || 'cash');
    setPaymentReference(p.paymentReference || '');
    setPayments(Array.isArray(p.payments) && p.payments.length > 0 ? p.payments : [{ method: 'cash', amount: '', reference: '' }]);
    setEnableSplitPayment(!!p.enableSplitPayment);
    setPaymentMode(p.paymentMode || 'pay_now');
    setAdvanceAmount(p.advanceAmount || '');
    setSkipAssignment(p.skipAssignment !== false);
    setAssignedTo(p.assignedTo || null);
    // Old dues added before the draft was saved come back with it. They only
    // count for the customer they were added for, and are checked against the
    // customer's current balance again when the order is placed.
    const d = p.duesCollect;
    setDuesCollect(d && d.enabled && p.customerId && d.customerId === p.customerId && Array.isArray(p.items) && p.items.length > 0
      ? { enabled: true, amount: String(d.amount || ''), method: d.method === 'upi' ? 'upi' : 'cash', customerId: p.customerId }
      : EMPTY_DUES);
    setActiveDraftId(draftId);
    // Local voice-note files are uploaded when the draft is saved; what comes
    // back here are the uploaded copies, shown as already attached.
    setPendingAttachments([]);
    setUploadedVoiceNotes(Array.isArray(p.voiceNoteUrls) ? p.voiceNoteUrls.filter((v) => v && v.url) : []);
    // Reload dues / order history, the same lookup the phone box and the
    // customer picker use, so the balance shows and saved-address chips
    // (which follow customerId / receiverId) work after resuming.
    setCustomerHistory(null);
    setReceiverHistory(null);
    const custDigits = String(p.customerPhone || '').replace(/\D/g, '');
    if (custDigits.length >= 10) {
      api.customerLookupEnhanced(p.customerPhone).then((res) => {
        if (res.data) setCustomerHistory(res.data);
      }).catch(() => {});
    }
    const recvDigits = String(p.receiverPhone || '').replace(/\D/g, '');
    if (recvDigits.length >= 10 && !p.senderSameAsReceiver) {
      api.customerLookupEnhanced(p.receiverPhone).then((res) => {
        if (res.data) setReceiverHistory(res.data);
      }).catch(() => {});
    }
  }, []);

  // Upload every pending voice note (order level and per item) and any picked
  // item photo that is still a local file, then return the draft payload that
  // points at the uploaded copies. Throws a plain-language Error if a voice
  // note cannot be uploaded, so the caller can keep the form as it is.
  const buildDraftPayloadWithUploads = useCallback(async () => {
    const uploadNote = async (a) => {
      try {
        const res = await api.uploadDraftVoiceNote(a.uri, a.durationSeconds);
        return { url: res.data.url, duration_seconds: res.data.duration_seconds ?? a.durationSeconds ?? null };
      } catch (err) {
        const e = new Error('A voice note could not be saved. Check your connection and try again. Your sale has not been cleared.');
        e.voiceNoteUpload = true;
        throw e;
      }
    };
    const voiceNoteUrls = [...uploadedVoiceNotes];
    for (const a of pendingAttachments) voiceNoteUrls.push(await uploadNote(a));
    const draftItems = [];
    for (const it of items) {
      const { pendingAttachments: itemPending, ...rest } = it;
      const uploaded = [...(it.uploadedVoiceNotes || [])];
      for (const a of (itemPending || [])) uploaded.push(await uploadNote(a));
      if (rest.image_url && !rest.image_url.startsWith('http') && !rest.image_url.startsWith('/')) {
        try {
          const img = await api.uploadGenericMedia(rest.image_url);
          if (img.success && img.url) rest.image_url = img.url;
        } catch (_) { /* keep the local photo reference */ }
      }
      draftItems.push({ ...rest, uploadedVoiceNotes: uploaded });
    }
    return { ...buildDraftPayload(), items: draftItems, voiceNoteUrls };
  }, [buildDraftPayload, uploadedVoiceNotes, pendingAttachments, items]);

  const loadDrafts = useCallback(async () => {
    setDraftsLoading(true);
    try {
      const params = { context: 'quick_checkout' };
      if (selectedLocation) params.location_id = selectedLocation;
      const res = await api.getSaleDrafts(params);
      setDrafts(res.data || []);
    } catch (err) {
      appAlert('Error', err.message || 'Failed to load drafts');
    } finally {
      setDraftsLoading(false);
    }
  }, [selectedLocation]);

  useFocusEffect(
    useCallback(() => {
      loadDrafts();
    }, [loadDrafts])
  );

  const resetForm = useCallback(() => {
    setShowBuyerGstin(false);
    setBuyerGstin('');
    setBuyerLegalName('');
    setCustomerName('');
    setCustomerPhone('');
    setCustomerAddress('');
    setItems([]);
    setScheduledDate('');
    setScheduledTime('');
    setOrderType('walk_in');
    setChannel('walk_in');
    setPreOrderType('pickup');
    setUseCustomerAsSender(true);
    setSenderSameAsReceiver(false);
    setSenderName('');
    setSenderPhone('');
    setSenderMessage('');
    setSenderAddress('');
    setReceiverName('');
    setReceiverPhone('');
    setReceiverId(null);
    setRouteId(null);
    setOrderNotes('');
    setDeliveryCharges('');
    setDiscountValue('');
    setDiscountType('fixed');
    setCustomerId(null);
    setMatchedCustomerName('');
    setCustomerHistory(null);
    setCustomerSuggestions([]);
    setReceiverHistory(null);
    setReceiverSuggestions([]);
    setPaymentMethod('cash');
    setPaymentReference('');
    setPayments([{ method: 'cash', amount: '', reference: '' }]);
    setEnableSplitPayment(false);
    setPaymentMode('pay_now');
    setAdvanceAmount('');
    setSkipAssignment(true);
    setActiveDraftId(null);
    setSubmitErrors([]);
    setPendingAttachments([]);
    setUploadedVoiceNotes([]);
    setChannelDetail('');
    setSourceOrderRequestId(null);
    setOccasion(NO_OCCASION);
    setPasted(false);
    setRush(false);
    setOwnerAdvanceAmount('');
    setOwnerAdvanceMethod('upi');
    setPaidInFull(false);
    setVendorId(null);
    setVendorName('');
    setVendorOrderRef('');
    channelFromRequestRef.current = false;
    // A new order in Phone & online starts on that mode's defaults again
    applyModeDefaults(checkoutModeRef.current);
  }, [applyModeDefaults]);

  const handleNewSale = useCallback(async () => {
    const hasAnyData = items.length > 0 || customerName.trim() || customerPhone.trim() || orderNotes.trim();
    if (hasAnyData) {
      setSavingDraft(true);
      try {
        await api.saveSaleDraft({
          id: activeDraftId,
          location_id: selectedLocation || null,
          context: 'quick_checkout',
          order_type: orderType,
          customer_name: customerName || null,
          customer_phone: customerPhone || null,
          customer_address: customerAddress || null,
          item_count: items.length,
          grand_total: totals.finalTotal,
          payload: await buildDraftPayloadWithUploads(),
        });
      } catch (err) {
        // Other auto-save errors are ignored, but never clear the screen while
        // a recorded voice note has not been saved anywhere yet.
        if (err?.voiceNoteUpload) {
          showAlert('Draft not saved', err.message);
          return false;
        }
      } finally {
        setSavingDraft(false);
      }
    }
    resetForm();
    loadDrafts();
    return true;
  }, [items.length, customerName, customerPhone, orderNotes, activeDraftId, selectedLocation, orderType, customerAddress, totals.finalTotal, buildDraftPayloadWithUploads, resetForm, loadDrafts]);

  // "New Order" from a customer's profile: fill the customer in once, then clear the
  // param so a later visit to this screen does not re-apply it. If a checkout is
  // already in progress it is saved as a draft and cleared first (the exact same
  // path as the New Sale button), so the customer never lands on someone else's cart.
  // Goes through the same selectCustomer path as picking from search, so
  // history/dues/addresses load.
  useEffect(() => {
    const pc = route.params?.prefillCustomer;
    if (!pc || !pc.id) return;
    navigation.setParams({ prefillCustomer: undefined });
    (async () => {
      const hasAnyData = items.length > 0 || customerName.trim() || customerPhone.trim() || orderNotes.trim();
      if (hasAnyData && !(customerId && String(customerId) === String(pc.id) && items.length === 0)) {
        const cleared = await handleNewSale();
        if (!cleared) return;
      }
      selectCustomer({ id: pc.id, name: pc.name, phone: pc.phone });
    })();
  }, [route.params?.prefillCustomer]);

  // Orders "+" (newOnlineOrder) and Approve on an order request
  // (prefillRequest): a fresh Phone & online order. An order already in
  // progress here is saved as a draft first, the same as New Sale.
  const requestAppliedRef = useRef(null);
  useEffect(() => {
    const token = route.params?.newOnlineOrder || route.params?.prefillRequestToken;
    const req = route.params?.prefillRequest || null;
    const design = route.params?.prefillDesign || null;
    if (!token || requestAppliedRef.current === token) return;
    requestAppliedRef.current = token;
    navigation.setParams({ newOnlineOrder: undefined, prefillRequest: undefined, prefillRequestToken: undefined, prefillDesign: undefined });
    (async () => {
      checkoutModeRef.current = 'online';
      setCheckoutMode('online');
      await prefsLoadedRef.current;
      const hasAnyData = items.length > 0 || customerName.trim() || customerPhone.trim() || orderNotes.trim();
      if (hasAnyData) {
        const cleared = await handleNewSale();
        if (!cleared) return;
      } else {
        resetForm();
      }
      if (design) setItems([galleryLine(blankLine, design)]);
      if (!req) return;

      const v = requestToForm(req);
      channelFromRequestRef.current = true;
      setSourceOrderRequestId(v.sourceOrderRequestId);
      setOrderType(v.orderType);
      setChannel(v.channel);
      setPaymentMode('later');
      setScheduledDate(v.scheduledDate);
      setScheduledTime(v.scheduledTime);
      if (v.customer) {
        if (v.customer.id) selectCustomer({ id: v.customer.id, name: v.customer.name, phone: v.customer.phone });
        else { setCustomerName(v.customer.name); setCustomerPhone(v.customer.phone); }
      }
      const notes = [v.notes];
      if (v.orderType === 'delivery') {
        setCustomerAddress(v.address);
        if (v.receiver) {
          setSenderSameAsReceiver(false);
          setReceiverName(v.receiver.name);
          setReceiverPhone(v.receiver.phone);
        } else {
          // "This order is for me"
          setSenderSameAsReceiver(true);
        }
        setSenderMessage(v.cardMessage);
      } else if (v.cardMessage) {
        notes.unshift(`Card message: ${v.cardMessage}`);
      }
      setOrderNotes(notes.filter(Boolean).join('\n'));

      // Catalog items at today's price; a custom item, or one no longer sold,
      // comes in with no price so the form asks for it.
      const lines = [];
      for (const it of v.items) {
        if (it.productId) {
          try {
            const { full, materials } = await loadFullProduct(it.productId);
            if (full.is_active === false || full.is_active === 0) throw new Error('inactive');
            lines.push({ ...blankLine(), ...productLineFields(full, { materials, locationId: selectedLocation }), quantity: String(it.quantity) });
            continue;
          } catch {
            lines.push({ ...blankLine(), name: `${it.name || 'Item'} (no longer sold - check with the customer)`, quantity: String(it.quantity) });
            continue;
          }
        }
        lines.push({ ...blankLine(), name: it.name, quantity: String(it.quantity) });
      }
      setItems(lines);
    })();
  }, [route.params?.newOnlineOrder, route.params?.prefillRequestToken]);

  // Fill order on the paste screen (prefillPaste): a fresh Phone & online order, filled from
  // the pasted WhatsApp message. An order already in progress is saved as a draft first.
  const pasteAppliedRef = useRef(null);
  useEffect(() => {
    const token = route.params?.prefillPasteToken;
    const paste = route.params?.prefillPaste || null;
    if (!token || !paste || pasteAppliedRef.current === token) return;
    pasteAppliedRef.current = token;
    navigation.setParams({ prefillPaste: undefined, prefillPasteToken: undefined });
    (async () => {
      checkoutModeRef.current = 'online';
      setCheckoutMode('online');
      await prefsLoadedRef.current;
      const hasAnyData = items.length > 0 || customerName.trim() || customerPhone.trim() || orderNotes.trim();
      if (hasAnyData) {
        const cleared = await handleNewSale();
        if (!cleared) return;
      } else {
        resetForm();
      }
      const v = pasteToCheckout(paste.fields, { isOwner });
      channelFromRequestRef.current = true;
      setPasted(true);
      setSourceOrderRequestId(null);
      setChannel(v.channel);
      setOrderType(v.orderType);
      setPaymentMode(v.paymentMode);
      setRush(v.rush);
      setScheduledDate(v.scheduledDate || '');
      setScheduledTime(v.scheduledTime || '');
      // Sender goes in the Customer / Sender fields
      setUseCustomerAsSender(true);
      setCustomerName(v.senderName);
      setCustomerPhone(v.senderPhone);
      const notes = [v.notes];
      if (v.orderType === 'delivery') {
        setCustomerAddress(v.address);
        setSenderSameAsReceiver(false);
        setReceiverName(v.receiverName);
        setReceiverPhone(v.receiverPhone);
        setSenderMessage(v.cardMessage);
      } else {
        if (v.cardMessage) notes.unshift(`Card message: ${v.cardMessage}`);
        if ((v.receiverName || v.receiverPhone) && (v.receiverName !== v.senderName || v.receiverPhone !== v.senderPhone)) notes.unshift(`Pickup by: ${[v.receiverName, v.receiverPhone].filter(Boolean).join(' · ')}`);
      }
      setOrderNotes(notes.filter(Boolean).join('\n'));
      setOccasion(v.occasion ? { occasion: v.occasion, occasion_label: '', occasion_yearly: false } : NO_OCCASION);
      const lines = v.items.map((it) => ({
        ...blankLine(), name: it.name, quantity: String(it.quantity || 1), price: it.price == null ? '' : String(it.price),
      }));
      // The pasted photo rides on the first item and is uploaded when the order is placed.
      if (paste.photoUri) {
        if (lines.length) lines[0].image_url = paste.photoUri;
        else lines.push({ ...blankLine(), image_url: paste.photoUri });
      }
      setItems(lines);
      if (isOwner) {
        setOwnerAdvanceAmount(v.advance ? String(v.advance.amount) : '');
        setOwnerAdvanceMethod(v.advance ? v.advance.method : 'upi');
        setPaidInFull(v.paidInFull);
        setVendorId(v.vendorId);
        setVendorOrderRef(v.vendorRef);
      }
    })();
  }, [route.params?.prefillPasteToken]);

  const handleSaveDraft = useCallback(async () => {
    if (savingDraft || submitting) return;
    const hasAnyData = items.length > 0 || customerName.trim() || customerPhone.trim() || orderNotes.trim();
    if (!hasAnyData) {
      appAlert('Nothing to save', 'Add at least one item or customer details before saving draft.');
      return;
    }

    setSavingDraft(true);
    try {
      await api.saveSaleDraft({
        id: activeDraftId,
        location_id: selectedLocation || null,
        context: 'quick_checkout',
        order_type: orderType,
        customer_name: customerName || null,
        customer_phone: customerPhone || null,
        customer_address: customerAddress || null,
        item_count: items.length,
        grand_total: totals.finalTotal,
        payload: await buildDraftPayloadWithUploads(),
      });
      resetForm();
      loadDrafts();
      return true;
    } catch (err) {
      showAlert('Draft not saved', err.message || 'The draft could not be saved. Please try again.');
      return false;
    } finally {
      setSavingDraft(false);
    }
  }, [savingDraft, submitting, items.length, customerName, customerPhone, orderNotes, activeDraftId, selectedLocation, orderType, customerAddress, totals.finalTotal, buildDraftPayloadWithUploads, resetForm, loadDrafts]);

  const handleOpenDraftPicker = useCallback(async () => {
    setDraftPickerVisible(true);
    await loadDrafts();
  }, [loadDrafts]);

  const handleResumeDraft = useCallback(async (draftId) => {
    const hasAnyData = items.length > 0 || customerName.trim() || customerPhone.trim() || orderNotes.trim();
    if (hasAnyData || activeDraftId) {
      setSavingDraft(true);
      try {
        await api.saveSaleDraft({
          id: activeDraftId,
          location_id: selectedLocation || null,
          context: 'quick_checkout',
          order_type: orderType,
          customer_name: customerName || null,
          customer_phone: customerPhone || null,
          customer_address: customerAddress || null,
          item_count: items.length,
          grand_total: totals.finalTotal,
          payload: await buildDraftPayloadWithUploads(),
        });
      } catch (err) {
        // Other auto-save errors are ignored, but never clear the screen while
        // a recorded voice note has not been saved anywhere yet.
        if (err?.voiceNoteUpload) {
          showAlert('Draft not saved', err.message);
          return;
        }
      } finally {
        setSavingDraft(false);
      }
    }

    try {
      const res = await api.getSaleDraft(draftId);
      const draft = res.data;
      applyDraftPayload(draft.payload, draft.id);
      setDraftPickerVisible(false);
      loadDrafts();
    } catch (err) {
      appAlert('Error', err.message || 'Failed to load draft');
    }
  }, [items.length, customerName, customerPhone, orderNotes, activeDraftId, selectedLocation, orderType, customerAddress, totals.finalTotal, buildDraftPayloadWithUploads, applyDraftPayload, loadDrafts]);

  const handleDeleteDraft = useCallback(async (draftId) => {
    try {
      await api.deleteSaleDraft(draftId);
      if (activeDraftId === draftId) setActiveDraftId(null);
      await loadDrafts();
    } catch (err) {
      appAlert('Error', err.message || 'Failed to delete draft');
    }
  }, [activeDraftId, loadDrafts]);

  useEffect(() => {
    const draftId = route.params?.draftId;
    if (!draftId) return;

    (async () => {
      try {
        const res = await api.getSaleDraft(draftId);
        const draft = res.data;
        applyDraftPayload(draft.payload, draft.id);
      } catch (err) {
        appAlert('Error', err.message || 'Failed to load draft');
      } finally {
        navigation.setParams({ draftId: undefined });
      }
    })();
  }, [route.params?.draftId, applyDraftPayload, navigation]);

  // Place order
  const handlePlaceOrder = async () => {
    if (submitting) {
      setSubmitErrors(['Order submission is already in progress. Please wait.']);
      return;
    }

    const validationErrors = [];
    if (totals.billError) validationErrors.push(`${totals.billError} Lower the discount.`);
    if (buyerGstin.trim() && buyerGstin.trim().length !== 15) validationErrors.push('The buyer GSTIN needs 15 letters and numbers. Finish it or clear it.');
    setSubmitErrors([]);

    if (!selectedLocation) validationErrors.push('Please select a location.');
    if (items.length === 0 && !pasted) validationErrors.push('Please add at least one item.');

    for (const item of items) {
      if (!item.name.trim()) {
        validationErrors.push('All items must have a name.');
        break;
      }
      if ((parseFloat(item.price) || 0) <= 0) {
        validationErrors.push('All items must have a valid price greater than 0.');
        break;
      }
    }

    if (orderType === 'pre_order' && !scheduledDate) {
      validationErrors.push('Please enter a scheduled date for pre-order.');
    }

    if (pasted) {
      // A pasted order only needs an address and an item. Sender and receiver
      // names and phones are filled in when they are in the message.
      const pasteErrors = pasteValidation({ pasted, needsDelivery, address: customerAddress, itemCount: items.length });
      for (const e of pasteErrors) if (!validationErrors.includes(e)) validationErrors.push(e);
    } else if (needsDelivery && !customerAddress.trim()) {
      validationErrors.push('Delivery address is required.');
    }

    const effectiveSenderName = (useCustomerAsSender ? customerName : senderName).trim();
    const effectiveSenderPhone = (useCustomerAsSender ? customerPhone : senderPhone).trim();
    const effectiveSenderId = useCustomerAsSender ? (customerId || null) : null;
    const effectiveCustomerName = (customerName || '').trim();
    const effectiveCustomerPhone = (customerPhone || '').trim();
    const effectiveReceiverName = (senderSameAsReceiver ? effectiveSenderName : receiverName).trim();
    const effectiveReceiverPhone = (senderSameAsReceiver ? effectiveSenderPhone : receiverPhone).trim();
    const effectiveReceiverId = senderSameAsReceiver ? effectiveSenderId : (receiverId || null);

    if (needsDelivery && !pasted && !effectiveSenderName) {
      validationErrors.push('Please enter sender/customer name.');
    }
    if (needsDelivery && !pasted && !effectiveSenderPhone) {
      validationErrors.push('Please enter sender/customer phone.');
    }
    if (needsDelivery && !pasted && !effectiveReceiverName) {
      validationErrors.push('Please enter receiver name.');
    }
    if (needsDelivery && !pasted && !effectiveReceiverPhone) {
      validationErrors.push('Please enter receiver phone.');
    }
    if (paymentMode === 'credit' && !effectiveSenderPhone) {
      validationErrors.push('Credit payments require sender phone details.');
    }
    if (showOwnerPasteFields && !paidInFull && ownerAdvanceAmount.trim()) {
      const adv = parseAdvance(ownerAdvanceAmount);
      if (adv == null) {
        validationErrors.push('Check the advance. Type how much you received, or clear the advance box.');
      } else if (adv > Math.round(Number(totals.finalTotal || 0) * 100) / 100) {
        validationErrors.push('The advance is more than the order total. Check the amount.');
      }
    }
    const occasionIssue = occasionProblem(occasion);
    if (occasionIssue) validationErrors.push(occasionIssue);

    const partialAdvance = parseFloat(advanceAmount) || 0;
    if (paymentMode === 'partial' && partialAdvance <= 0) {
      validationErrors.push('Please enter an advance payment amount for partial pay.');
    }
    if (paymentMode === 'partial' && partialAdvance >= totals.finalTotal) {
      validationErrors.push('Advance amount must be less than total for partial payment.');
    }

    if (paymentMode === 'pay_now') {
      if (enableSplitPayment) {
        const entered = payments.reduce((sum, p) => sum + (parseFloat(p.amount) || 0), 0);
        if (entered <= 0) {
          validationErrors.push('Enter at least one payment amount.');
        // Same sum-check 'partial' mode already has below — without it, a
        // typo'd split (entered too low or too high vs the actual total)
        // was accepted silently: too low quietly created a 'partial'-status
        // sale mislabeled as fully paid up front, too high overcredited the
        // register with no warning (found in the same audit, 2026-09-04).
        } else if (Math.abs(entered - totals.finalTotal) > 0.01) {
          validationErrors.push(`Split payments (₹${entered.toFixed(2)}) must add up to the total (₹${totals.finalTotal.toFixed(2)}).`);
        }
      }
    }

    // A split partial advance (e.g. ₹200 cash + ₹300 UPI) must actually sum
    // to the stated Advance Payment amount — the server computes the
    // delivery's COD amount from the REAL sum of what's submitted here
    // (grand_total - totalPaid), not from the Advance Payment field, so a
    // mismatch would silently change how much COD gets collected later
    // without the "Balance ₹X to be collected later" line ever updating to
    // say so.
    if (paymentMode === 'partial' && enableSplitPayment) {
      const splitEntered = payments.reduce((sum, p) => sum + (parseFloat(p.amount) || 0), 0);
      if (Math.abs(splitEntered - partialAdvance) > 0.01) {
        validationErrors.push(`Split payments (₹${splitEntered.toFixed(2)}) must add up to the advance amount (₹${partialAdvance.toFixed(2)}).`);
      }
    }

    // Old dues added to this order (from the Old dues panel) are taken in the
    // method chosen there, after the order is created.
    const collectingDues = !!(duesCollect.enabled && customerId && customerHistory?.credit_balance > 0);
    if (collectingDues) {
      const duesErr = duesAmountError(customerHistory.credit_balance, duesCollect);
      if (duesErr) validationErrors.push(duesErr);
    }
    const duesMethod = duesCollect.method === 'upi' ? 'upi' : 'cash';

    if (validationErrors.length > 0) {
      setSubmitErrors(validationErrors);
      showAlert('Cannot submit order', validationErrors[0]);
      return;
    }

    // Register guard — only when a cash payment is actually about to be
    // submitted. This used to run unconditionally on every checkout,
    // including paymentMode === 'credit' (sends payments: [] — zero cash,
    // ever) and a pure card/UPI pay_now — blocking a legitimate credit or
    // card sale for a register state that has nothing to do with it.
    // LogOrderScreen.js's equivalent check already scopes this correctly
    // (`if (paymentMethod === 'cash')`); this screen was the one that
    // didn't (found live, 2026-09-04 cash-register/expense audit).
    //
    // 'partial' used to check payments[0]?.method here — the same stale
    // reference the actual submission logic used to have, before THAT was
    // fixed to properly branch on enableSplitPayment (same audit, found
    // when a split ₹200 cash + ₹300 UPI advance was being submitted as one
    // ₹500 cash entry). Kept in sync with paymentEntries' construction
    // above: both 'pay_now' and 'partial' now ask the same question the
    // same way.
    const willPayCash = (paymentMode === 'pay_now' || paymentMode === 'partial')
      ? (enableSplitPayment ? payments.some((p) => p.method === 'cash' && (parseFloat(p.amount) || 0) > 0) : paymentMethod === 'cash')
      : false; // 'credit' and 'cod' never submit a payment at checkout time
    if (willPayCash || (collectingDues && duesMethod === 'cash')) {
      const isRegOpen = await checkRegisterStatus(selectedLocation);
      if (!isRegOpen) {
        // Open it right here (or save a draft) instead of a trip to Cash Register.
        setSubmitErrors([]);
        setShowOpenRegister(true);
        return;
      }
    }

    setSubmitting(true);
    try {
      const processedItems = await Promise.all(items.map(async (item) => {
        let finalImageUrl = item.image_url;
        if (finalImageUrl && !finalImageUrl.startsWith('http') && !finalImageUrl.startsWith('/')) {
          try {
            const res = await api.uploadGenericMedia(finalImageUrl);
            if (res.success && res.url) {
              finalImageUrl = res.url;
            }
          } catch (err) { console.log('Image upload failed', err); }
        }
        return { ...item, image_url: finalImageUrl };
      }));

      // Build cart items
      const cartItems = processedItems.map(item => ({
        // Shelf price (GST included); the server works out the GST split
        unit_price: Math.round((parseFloat(item.price) || 0) * 100) / 100,
        tax_rate: resolveItemTaxRate(item),
        hsn_code: resolveItemHsn(item) || null,
        product_id: item.baseProduct?.id || null,
        material_id: item.baseMaterial?.id || null,
        material_variant_id: item.baseVariant?.id || null,
        product_name: item.name,
        product_sku: item.baseProduct?.sku || item.baseMaterial?.sku || '',
        quantity: parseInt(item.quantity) || 1,
        custom_materials: (item.materials || [])
          .filter(m => m.material_id)
          .map(m => ({ material_id: m.material_id, name: m.name, qty_per_unit: parseFloat(m.qty) || 1 })),
        special_instructions: item.special_instructions || '',
        image_url: item.image_url || '',
        fulfill_from_stock: item.fulfill_from_stock || false,
        gallery_design_id: item.gallery_design_id || null,
      }));

      const { discountAmount, delivery, finalTotal: finalGrandTotal } = totals;
      const roundedGrandTotal = Math.round(Number(finalGrandTotal || 0) * 100) / 100;
      const discVal = parseFloat(discountValue) || 0;

      // Payment entries
      // Advance amount for 'partial' mode.
      const roundedAdvanceAmount = Math.round((parseFloat(advanceAmount) || 0) * 100) / 100;

      let paymentEntries = [];
      if (paymentMode === 'pay_now' || paymentMode === 'partial') {
        // 'partial' used to hardcode payments[0].method + the full advance
        // amount here, REGARDLESS of enableSplitPayment — so the visible
        // (non-split) Payment Method chips did nothing at all (selecting
        // UPI still submitted whatever payments[0] happened to be, which
        // defaults to 'cash' and is only ever touched by the split editor),
        // and a split advance (e.g. ₹200 cash + ₹300 UPI) collapsed to one
        // entry using only the first row's method for the WHOLE advance.
        // Both silently recorded a card/UPI advance as cash on the register.
        // Found live, 2026-09-04. Now mirrors pay_now's own (already
        // correct) branching exactly.
        const totalForMode = paymentMode === 'partial' ? roundedAdvanceAmount : roundedGrandTotal;
        if (enableSplitPayment) {
          paymentEntries = payments.map(p => ({
            method: p.method,
            amount: parseFloat(p.amount) || 0,
            reference_number: p.reference.trim() || null,
          })).filter(p => p.amount > 0);
        } else {
          paymentEntries = [{
            method: paymentMethod,
            amount: totalForMode,
            reference_number: paymentReference.trim() || null,
          }];
        }
      }

      const saleData = {
        location_id: selectedLocation,
        order_type: orderType,
        channel,
        channel_detail: channel === 'other_app' ? (channelDetail.trim() || null) : null,
        ...(sourceOrderRequestId ? { source_order_request_id: sourceOrderRequestId } : {}),
        customer_id: needsDelivery ? (customerId || null) : customerId,
        customer_name: needsDelivery ? (effectiveCustomerName || null) : (customerName.trim() || null),
        customer_phone: needsDelivery ? (effectiveCustomerPhone || null) : (customerPhone.trim() || null),
        discount_type: discountAmount > 0 ? discountType : null,
        discount_value: discVal,
        delivery_charges: delivery,
        notes: orderNotes || null,
        ...(buyerGstin.trim() ? { buyer_gstin: buyerGstin.trim(), buyer_legal_name: buyerLegalName.trim() || null } : {}),
        delivery_address: needsDelivery ? customerAddress.trim() : null,
        sender_customer_id: needsDelivery ? (useCustomerAsSender ? (effectiveSenderId || null) : null) : null,
        receiver_customer_id: needsDelivery ? (effectiveReceiverId || null) : null,
        sender_same_as_receiver: needsDelivery ? senderSameAsReceiver : false,
        sender_name: needsDelivery ? (effectiveSenderName || null) : null,
        sender_phone: needsDelivery ? (effectiveSenderPhone || null) : null,
        receiver_name: needsDelivery ? (effectiveReceiverName || null) : null,
        receiver_phone: needsDelivery ? (effectiveReceiverPhone || null) : null,
        sender_address: needsDelivery ? (senderAddress.trim() || null) : null,
        sender_address_label: null,
        receiver_address_label: null,
        sender_message: needsDelivery ? (senderMessage.trim() || null) : null,
        scheduled_date: scheduledDate || null,
        scheduled_time: scheduledTime || null,
        items: cartItems,
        payments: (paymentMode === 'pay_now' || paymentMode === 'partial') ? paymentEntries : [],
        is_credit_sale: paymentMode === 'credit',
        advance_amount: paymentMode === 'partial' ? roundedAdvanceAmount : 0,
        skip_assignment: skipAssignment,
        assigned_to: !skipAssignment ? assignedTo : null,
        route_id: needsDelivery ? (routeId || null) : null,
        ...(soldBy != null ? { sold_by: soldBy } : {}),
        ...occasionPayload(occasion),
        ...pasteSaleExtras({
          pasted: showOwnerPasteFields,
          paymentMode,
          isOwner,
          advance: { amount: parseAdvance(ownerAdvanceAmount) || 0, method: ownerAdvanceMethod },
          paidInFull,
          grandTotal: roundedGrandTotal,
          vendorId,
          vendorRef: vendorOrderRef,
          rush: checkoutMode === 'online' && rush,
        }),
      };

      if (orderType === 'pre_order') {
        const advance = Math.round((parseFloat(advanceAmount) || 0) * 100) / 100;
        saleData.pre_order = {
          scheduled_date: scheduledDate,
          scheduled_time: scheduledTime || null,
          advance_amount: advance,
          remaining_amount: Math.max(0, roundedGrandTotal - advance),
          delivery_address: needsDelivery ? customerAddress.trim() : null,
          special_instructions: orderNotes || null,
        };
      }

      const override = discountOverrideRef.current;
      discountOverrideRef.current = null;
      if (override) saleData.discount_override = override;

      const res = await api.createSale(saleData);
      if (res.success) {
        setDiscountOk(null);
        setSoldBy(null);
        setOccasion(NO_OCCASION);
        setPasted(false);
        // Next phone or online order starts on the same channel (and app name)
        if (checkoutModeRef.current === 'online' && ONLINE_CHANNELS.some((c) => c.key === channel) && !channelFromRequestRef.current) {
          lastOnlineRef.current = { channel, app: channel === 'other_app' ? channelDetail.trim() : lastOnlineRef.current.app };
          AsyncStorage.setItem(LAST_ONLINE_CHANNEL_KEY, channel).catch(() => {});
          if (channel === 'other_app' && channelDetail.trim()) AsyncStorage.setItem(LAST_OTHER_APP_KEY, channelDetail.trim()).catch(() => {});
        }
        channelFromRequestRef.current = false;
        setSourceOrderRequestId(null);
        setSubmitErrors([]);
        if (activeDraftId) {
          try {
            await api.deleteSaleDraft(activeDraftId);
          } catch (_) { }
          setActiveDraftId(null);
        }

        // Dues payment: the order stands no matter what happens here, and a
        // failure is told to staff once, never retried silently.
        if (collectingDues) {
          const duesAmt = Math.round((parseFloat(duesCollect.amount) || 0) * 100) / 100;
          try {
            await api.addCreditPayment(customerId, {
              amount: duesAmt,
              method: duesMethod,
              location_id: selectedLocation,
              notes: 'Collected at checkout',
              exclude_sale_id: res.data?.id || undefined,
            });
          } catch (err) {
            showAlert('Order saved', `Order saved. The ₹${duesAmt} dues payment was not recorded — record it from the customer's page.`);
          }
        }

        // The sale now exists — from here on, any failure is an attachment
        // problem, not a sale problem. Never treat it as a failed checkout
        // (that would invite a duplicate re-submit); just let the staff
        // member know they'll need to re-attach it from the order later.
        // Try each attachment (order-level and per-item) independently — one
        // failing shouldn't stop the rest from uploading.
        let failedCount = 0;
        for (const att of pendingAttachments) {
          try {
            await api.uploadSaleAttachment(res.data.id, att.uri, att.type, att.durationSeconds);
          } catch (err) {
            failedCount += 1;
          }
        }
        // savedItems[i] pairs with cartItems[i] (and therefore items[i]) by
        // position — the server preserves the request array's order, so this is
        // the only way to learn each item's real sale_item_id after creation.
        const savedItems = res.data?.items || [];
        for (let i = 0; i < items.length; i++) {
          const itemAttachments = items[i]?.pendingAttachments || [];
          const savedItemId = savedItems[i]?.id;
          if (itemAttachments.length === 0 || !savedItemId) continue;
          for (const att of itemAttachments) {
            try {
              await api.uploadSaleAttachment(res.data.id, att.uri, att.type, att.durationSeconds, savedItemId);
            } catch (err) {
              failedCount += 1;
            }
          }
        }
        // Voice notes uploaded earlier by a saved draft are attached by URL.
        let missingCount = 0;
        const attachUploaded = async (note, saleItemId) => {
          try {
            await api.attachFromUrl(res.data.id, note.url, note.duration_seconds, saleItemId);
          } catch (err) {
            if (err?.status === 400) missingCount += 1;
            else failedCount += 1;
          }
        };
        for (const note of uploadedVoiceNotes) await attachUploaded(note);
        for (let i = 0; i < items.length; i++) {
          const savedItemId = savedItems[i]?.id;
          if (!savedItemId) continue;
          for (const note of (items[i]?.uploadedVoiceNotes || [])) await attachUploaded(note, savedItemId);
        }
        if (missingCount > 0) {
          showAlert('Order saved', `Order saved. ${missingCount} voice note(s) from the draft were missing and were not attached.`);
        }
        if (failedCount > 0) {
          const noun = failedCount === 1 ? 'attachment' : 'attachments';
          const pronoun = failedCount === 1 ? 'it' : 'them';
          const msg = `The order was placed, but ${failedCount} ${noun} could not be uploaded. You can add ${pronoun} again from the order later.`;
          appAlert('Attachment not saved', msg);
        }

        navigation.dispatch(
          CommonActions.reset({
            index: 1,
            routes: [
              { name: 'QuickCheckout', params: { returnMode: checkoutModeRef.current } },
              { name: 'SaleDetail', params: { saleId: res.data.id, fromCheckout: true } },
            ],
          })
        );
      } else {
        const message = res.message || 'Failed to place order';
        setSubmitErrors([message]);
        appAlert('Error', message);
      }
    } catch (err) {
      const backendErrors = Array.isArray(err?.errors)
        ? err.errors.map((e) => e?.msg).filter(Boolean)
        : [];
      const fallbackMessage = err?.message || 'Failed to place order';
      const messages = backendErrors.length > 0 ? backendErrors : [fallbackMessage];
      if (typeof err?.code === 'string' && err.code.startsWith('DISCOUNT_') && ['counter_staff', 'employee'].includes(user?.role)) {
        // Needs (another) approval, or the code / PIN was wrong: on the pad
        setDiscountOk((cur) => (cur ? { ...cur, error: fallbackMessage } : { message: fallbackMessage, error: '' }));
        return;
      }
      setDiscountOk(null);
      setSubmitErrors(messages);
      appAlert('Error', messages[0]);
    } finally {
      setSubmitting(false);
    }
  };

  const handleDateConfirm = (date) => {
    setShowDatePicker(false);
    const yyyy = date.getFullYear();
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    const dd = String(date.getDate()).padStart(2, '0');
    setScheduledDate(`${yyyy}-${mm}-${dd}`);
    setDatePickerDate(date);
  };

  const handleTimeConfirm = (date) => {
    setShowTimePicker(false);
    const hh = String(date.getHours()).padStart(2, '0');
    const min = String(date.getMinutes()).padStart(2, '0');
    setScheduledTime(`${hh}:${min}`);
    setDatePickerDate(date);
  };

  const pickImage = async (idx) => {
    try {
      if (Platform.OS !== 'web') {
        const { status } = await ImagePicker.requestMediaLibraryPermissionsAsync();
        if (status !== 'granted') {
          appAlert('Permission Required', 'We need access to your photos to add a product image.');
          return;
        }
      }

      let result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ImagePicker.MediaType?.Images || 'images',
        allowsEditing: true,
        quality: 0.8,
      });

      if (!result.canceled && result.assets && result.assets.length > 0) {
        updateItem(idx, 'image_url', result.assets[0].uri);
      }
    } catch (err) {
      console.error('Image picker error:', err);
      const msg = 'Could not open image library';
      appAlert('Could not open photos', msg);
    }
  };

  return (
    <KeyboardAvoidingView
      style={{ flex: 1 }}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      keyboardVerticalOffset={Platform.OS === 'ios' ? 90 : 0}
    >
      <View style={styles.modeBar}>
        <View style={styles.modeSwitch} accessibilityRole="tablist">
          {[['quick', 'Quick sale'], ['full', 'Counter order'], ['online', 'Phone & online']].map(([m, label]) => {
            const on = checkoutMode === m;
            return (
              <TouchableOpacity
                key={m}
                onPress={() => chooseCheckoutMode(m)}
                accessibilityRole="tab"
                accessibilityState={{ selected: on }}
                style={[styles.modeBtn, on && styles.modeBtnOn]}
              >
                <Text style={[styles.modeText, on && styles.modeTextOn]}>{label}</Text>
              </TouchableOpacity>
            );
          })}
        </View>
        {checkoutMode === 'quick' && (
          <TouchableOpacity onPress={() => setQuickHelpSignal((n) => n + 1)} style={styles.modeHelp} accessibilityRole="button">
            <Ionicons name="information-circle-outline" size={20} color={Colors.primary} />
            <Text style={styles.modeHelpText}>How this works</Text>
          </TouchableOpacity>
        )}
        {!!modeBlockMsg && checkoutMode === 'quick' && (
          <Text style={styles.modeBlockText} accessibilityLiveRegion="polite">{modeBlockMsg}</Text>
        )}
      </View>

      {checkoutMode === 'quick' && (
        <QuickSalePanel
          locationId={selectedLocation || activeLocation?.id || null}
          navigation={navigation}
          helpSignal={quickHelpSignal}
          onBusyChange={setQuickBusy}
        />
      )}

      {/* Counter order / Phone & online share one form. It stays mounted while
          Quick sale shows, so switching back keeps the cart. */}
      <ScrollView
        style={[styles.container, (checkoutMode !== 'full' && checkoutMode !== 'online') && { display: 'none' }]}
        contentContainerStyle={[styles.content, { alignSelf: 'center', maxWidth: 800, width: '100%' }]}
        keyboardShouldPersistTaps="handled"
      >

        {/* ── Top Section: Drafts ── */}
        <View style={{ flexDirection: 'row', alignItems: 'center', marginBottom: Spacing.md, width: '100%' }}>
          <View style={{ flex: 1, minWidth: 0 }}>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flex: 1 }} contentContainerStyle={{ gap: 8, paddingBottom: 4 }}>
              {!activeDraftId && (
                <TouchableOpacity style={[styles.draftChipTop, styles.draftChipTopActive]}>
                  <Text style={[styles.draftChipTopText, styles.draftChipTopTextActive]}>
                    * Current Sale {items.length > 0 ? `• ${items.length} items` : ''}
                  </Text>
                </TouchableOpacity>
              )}
              {drafts.map((draft, index) => {
                 const isActive = activeDraftId === draft.id;
                 let title = `Sale ${index + 1}`;
                 if (draft.customer_name || draft.payload?.customerName) {
                   title = draft.customer_name || draft.payload.customerName;
                 } else if (draft.payload?.items && draft.payload.items.length > 0) {
                   const firstItem = draft.payload.items[0];
                   title = firstItem.product_name || firstItem.name || `Sale ${index + 1}`;
                   if (title.length > 18) title = title.substring(0, 15) + '...';
                 } else if (draft.created_at) {
                   const d = new Date(draft.created_at);
                   title = `Sale ${d.toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'})}`;
                 }

                 return (
                   <TouchableOpacity 
                     key={draft.id} 
                     style={[styles.draftChipTop, isActive && styles.draftChipTopActive]} 
                     onPress={() => {
                       if (activeDraftId !== draft.id) {
                         handleResumeDraft(draft.id);
                       }
                     }}
                   >
                     <Text style={[styles.draftChipTopText, isActive && styles.draftChipTopTextActive]}>
                       {isActive ? '* ' : ''}{title} • {draft.item_count} items
                     </Text>
                     <TouchableOpacity onPress={() => handleDeleteDraft(draft.id)} style={{marginLeft: 4, padding: 2}}>
                       <Ionicons name="close" size={16} color={isActive ? '#fff' : Colors.textLight} />
                     </TouchableOpacity>
                   </TouchableOpacity>
                 );
              })}
            </ScrollView>
          </View>
          <TouchableOpacity style={styles.newSaleBtnTop} onPress={handleNewSale}>
            <Ionicons name="add" size={16} color={Colors.primary} style={{ marginRight: 2 }} />
            <Text style={styles.newSaleBtnTopText}>New sale</Text>
          </TouchableOpacity>
        </View>

        {/* ── Section 1: Order Type (Moved to Top) ── */}
        <View style={styles.section}>
          <View style={styles.sectionHeader}>
            <View style={styles.sectionIcon}>
              <Ionicons name="cart" size={20} color={Colors.primary} />
            </View>
            <Text style={styles.sectionTitle}>Order Type</Text>
          </View>
          <View style={[styles.orderTypeRow, { marginBottom: 2 }]}>
            {(checkoutMode === 'online'
              ? ONLINE_ORDER_TYPES.map((k) => ORDER_TYPES.find((t) => t.key === k))
              : ORDER_TYPES).map(t => (
              <TouchableOpacity
                key={t.key}
                style={[
                  styles.orderTypeBtn,
                  isNarrowMobile && styles.orderTypeBtnCompact,
                  orderType === t.key && { backgroundColor: t.color, borderColor: t.color }
                ]}
                onPress={() => {
                  setOrderType(t.key);
                }}
              >
                <Ionicons name={t.icon} size={24} color={orderType === t.key ? '#fff' : t.color} />
                <Text
                  numberOfLines={1}
                  style={[
                    styles.orderTypeBtnText,
                    isNarrowMobile && styles.orderTypeBtnTextCompact,
                    orderType === t.key && { color: '#fff' }
                  ]}
                >
                  {t.label}
                </Text>
              </TouchableOpacity>
            ))}
          </View>
          <View style={{ marginTop: Spacing.sm }}>
            <Text style={styles.label}>Where did this order come from?</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: Spacing.xs }}>
              {(checkoutMode === 'online' ? ONLINE_CHANNELS : CHANNELS).map((c) => {
                const on = channel === c.key;
                return (
                  <TouchableOpacity
                    key={c.key}
                    style={[styles.chip, styles.channelChip, on && styles.chipActive]}
                    onPress={() => setChannel(c.key)}
                    accessibilityRole="radio"
                    accessibilityState={{ selected: on }}
                  >
                    <Ionicons name={c.icon} size={16} color={on ? Colors.white : Colors.textSecondary} />
                    <Text style={[styles.chipText, on && styles.chipTextActive]}>{c.label}</Text>
                  </TouchableOpacity>
                );
              })}
            </ScrollView>
            {channel === 'other_app' && (
              <View style={{ marginTop: Spacing.sm }}>
                <Text style={styles.label}>Which app?</Text>
                <TextInput
                  style={styles.input}
                  value={channelDetail}
                  onChangeText={(t) => setChannelDetail(t.slice(0, 60))}
                  placeholder="e.g. Swiggy"
                  placeholderTextColor={Colors.textLight}
                  maxLength={60}
                  accessibilityLabel="Which app the order came from"
                />
              </View>
            )}
          </View>
          {locations.length > 1 && (
            <View style={{ marginTop: Spacing.sm }}>
              <Text style={styles.label}>Location</Text>
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: Spacing.xs }}>
                {locations.map(loc => (
                  <TouchableOpacity
                    key={loc.id}
                    style={[styles.chip, selectedLocation === loc.id && styles.chipActive]}
                    onPress={() => setSelectedLocation(loc.id)}
                  >
                    <Text style={[styles.chipText, selectedLocation === loc.id && styles.chipTextActive]}>{loc.name}</Text>
                  </TouchableOpacity>
                ))}
              </ScrollView>
            </View>
          )}

          {orderType === 'pre_order' && (
            <View style={{ marginTop: Spacing.sm }}>
              <Text style={styles.label}>Pre-order Mode</Text>
              <View style={{ flexDirection: 'row', gap: Spacing.xs, flexWrap: 'wrap' }}>
                <TouchableOpacity
                  style={[styles.chip, { flex: 1, minWidth: 120, alignItems: 'center' }, preOrderType === 'pickup' && styles.chipActive]}
                  onPress={() => setPreOrderType('pickup')}
                >
                  <Text style={[styles.chipText, preOrderType === 'pickup' && styles.chipTextActive]}>Pickup</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.chip, { flex: 1, minWidth: 120, alignItems: 'center' }, preOrderType === 'delivery' && styles.chipActive]}
                  onPress={() => setPreOrderType('delivery')}
                >
                  <Text style={[styles.chipText, preOrderType === 'delivery' && styles.chipTextActive]}>Delivery</Text>
                </TouchableOpacity>
              </View>
            </View>
          )}

          {/* Scheduled date/time — for pickup, delivery, pre-order */}
          {(orderType === 'pickup' || orderType === 'delivery' || orderType === 'pre_order') && (
            <View style={{ marginTop: Spacing.md }}>
              <Text style={styles.label}>Scheduled Date & Time {orderType === 'pre_order' ? '(date required)' : '(optional)'}</Text>
              <View style={[styles.fieldRow, { gap: Spacing.sm }]}>
                <TouchableOpacity
                  style={[styles.input, { flex: 1, flexDirection: 'row', alignItems: 'center' }]}
                  onPress={() => setShowDatePicker(true)}
                >
                  <Ionicons name="calendar-outline" size={18} color={scheduledDate ? Colors.primary : Colors.textLight} style={{ marginRight: 8 }} />
                  <Text style={{ color: scheduledDate ? Colors.text : Colors.textLight }}>
                    {scheduledDate || 'Select Date'}
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.input, { flex: 1, flexDirection: 'row', alignItems: 'center' }]}
                  onPress={() => setShowTimePicker(true)}
                >
                  <Ionicons name="time-outline" size={18} color={scheduledTime ? Colors.primary : Colors.textLight} style={{ marginRight: 8 }} />
                  <Text style={{ color: scheduledTime ? Colors.text : Colors.textLight }}>
                    {scheduledTime || 'Select Time'}
                  </Text>
                </TouchableOpacity>
              </View>
              {(scheduledDate || scheduledTime) && (
                <TouchableOpacity onPress={() => { setScheduledDate(''); setScheduledTime(''); }} style={{ marginTop: 4 }}>
                  <Text style={{ fontSize: FontSize.xs, color: Colors.error }}>Clear date/time</Text>
                </TouchableOpacity>
              )}
            </View>
          )}
        </View>

        {/* ── Section 2: Customer / Receiver ── */}
        <View style={[styles.section, (showSuggestions || showReceiverSuggestions) && { zIndex: 10 }]}>
          <View style={styles.sectionHeader}>
            <View style={styles.sectionIcon}>
              <Ionicons name="person" size={20} color={Colors.primary} />
            </View>
            <Text style={styles.sectionTitle}>{needsDelivery ? 'Sender & Receiver Details' : 'Customer Details'}</Text>
          </View>
          <View style={styles.fieldRow}>
            <View style={styles.fieldHalf}>
              <Text style={styles.label}>{needsDelivery ? `Customer / Sender Phone${pasted ? '' : ' *'}` : paymentMode === 'credit' ? 'Phone *' : 'Phone (optional)'}</Text>
              <TextInput
                style={styles.input}
                value={customerPhone}
                onChangeText={handlePhoneChange}
                placeholder="Phone number"
                placeholderTextColor={Colors.textLight}
                keyboardType="phone-pad"
              />
              {showSuggestions && customerSearchTarget === 'phone' && customerSuggestions.length > 0 && (
                <ScrollView style={[styles.suggestionsBox, { maxHeight: 180 }]} nestedScrollEnabled keyboardShouldPersistTaps="handled">
                  {customerSuggestions.map((c, idx) => (
                    <TouchableOpacity key={c.phone + idx} style={styles.suggestionItem} onPress={() => selectCustomer(c)}>
                      <Ionicons name={c.id ? 'person' : 'person-outline'} size={16} color={Colors.primary} />
                      <View style={{ flex: 1, marginLeft: 8 }}>
                        <Text style={styles.suggestionName}>{c.name || 'Unknown'}</Text>
                        <Text style={styles.suggestionPhone}>{c.phone}{Number(c.credit_balance) > 0 ? ` • Owes ₹${Math.round(c.credit_balance)}` : ''}</Text>
                      </View>
                    </TouchableOpacity>
                  ))}
                </ScrollView>
              )}
            </View>
            <View style={styles.fieldHalf}>
              <Text style={styles.label}>{needsDelivery ? `Customer / Sender Name${pasted ? '' : ' *'}` : 'Name (optional)'}</Text>
              <TextInput
                style={styles.input}
                value={customerName}
                onChangeText={handleNameChange}
                placeholder="Name"
                placeholderTextColor={Colors.textLight}
              />
              {customerId ? <SavedAsNote savedName={matchedCustomerName} typedName={customerName} /> : null}
              {showSuggestions && customerSearchTarget === 'name' && customerSuggestions.length > 0 && (
                <ScrollView style={[styles.suggestionsBox, { maxHeight: 180 }]} nestedScrollEnabled keyboardShouldPersistTaps="handled">
                  {customerSuggestions.map((c, idx) => (
                    <TouchableOpacity key={c.phone + idx} style={styles.suggestionItem} onPress={() => selectCustomer(c)}>
                      <Ionicons name={c.id ? 'person' : 'person-outline'} size={16} color={Colors.primary} />
                      <View style={{ flex: 1, marginLeft: 8 }}>
                        <Text style={styles.suggestionName}>{c.name || 'Unknown'}</Text>
                        <Text style={styles.suggestionPhone}>{c.phone}{Number(c.credit_balance) > 0 ? ` • Owes ₹${Math.round(c.credit_balance)}` : ''}</Text>
                      </View>
                    </TouchableOpacity>
                  ))}
                </ScrollView>
              )}
            </View>
          </View>
          {customerHistory && (
            <View style={[styles.customerHint, customerId && styles.customerHintRegistered]}>
              <Ionicons name="person-circle" size={16} color={customerId ? Colors.success : Colors.primary} />
              <Text style={[styles.customerHintText, customerId && styles.customerHintTextRegistered]}>
                {historyLine(customerId ? '✓ Registered' : 'Returning', 'customer', customerHistory)}
              </Text>
            </View>
          )}
          {/* Old dues: one card, one button. The panel it opens takes the dues
              now, or adds them to this order when there are items. */}
          {customerId && customerHistory && customerHistory.credit_balance > 0 ? (
            <OldDuesCard
              dueAmount={customerHistory.credit_balance}
              value={duesCollect}
              onCollect={() => setShowDuesSheet(true)}
              onRemove={() => setDuesCollect(EMPTY_DUES)}
            />
          ) : customerHistory && customerHistory.credit_balance > 0 ? (
            <View style={[styles.customerHint, { backgroundColor: Colors.error + '10', borderColor: Colors.error + '30', marginTop: 4 }]}>
              <Ionicons name="alert-circle" size={16} color={Colors.error} />
              <Text style={[styles.customerHintText, { color: Colors.error, fontWeight: '600' }]}>
                Previous Dues Pending: ₹{Number(customerHistory.credit_balance).toFixed(2)}
              </Text>
            </View>
          ) : null}
          {needsDelivery && (
            <>
              <TouchableOpacity
                style={styles.checkRow}
                onPress={() => {
                  const next = !useCustomerAsSender;
                  if (!next) {
                    if (!senderName) setSenderName(customerName || '');
                    if (!senderPhone) setSenderPhone(customerPhone || '');
                  }
                  setUseCustomerAsSender(next);
                }}
              >
                <Ionicons name={useCustomerAsSender ? 'checkbox' : 'square-outline'} size={20} color={useCustomerAsSender ? Colors.primary : Colors.textLight} />
                <Text style={styles.checkLabel}>Use customer as sender</Text>
              </TouchableOpacity>

              <TouchableOpacity style={styles.checkRow} onPress={() => setSenderSameAsReceiver(!senderSameAsReceiver)}>
                <Ionicons name={senderSameAsReceiver ? 'checkbox' : 'square-outline'} size={20} color={senderSameAsReceiver ? Colors.primary : Colors.textLight} />
                <Text style={styles.checkLabel}>Self Receive</Text>
              </TouchableOpacity>

              {!useCustomerAsSender && (
                <>
                  <Text style={styles.label}>{pasted ? 'Sender Details' : 'Sender Details *'}</Text>
                  <View style={styles.fieldRow}>
                    <View style={styles.fieldHalf}>
                      <TextInput
                        style={styles.input}
                        value={senderName}
                        onChangeText={setSenderName}
                        placeholder="Sender name"
                        placeholderTextColor={Colors.textLight}
                      />
                    </View>
                    <View style={styles.fieldHalf}>
                      <TextInput
                        style={styles.input}
                        value={senderPhone}
                        onChangeText={(v) => setSenderPhone(v.replace(/[^0-9+\-\s()]/g, ''))}
                        placeholder="Sender phone"
                        placeholderTextColor={Colors.textLight}
                        keyboardType="phone-pad"
                      />
                    </View>
                  </View>
                </>
              )}

              {!senderSameAsReceiver && (
                <>
                  <Text style={styles.label}>{pasted ? 'Receiver Details' : 'Receiver Details *'}</Text>
                  <View style={styles.fieldRow}>
                    <View style={styles.fieldHalf}>
                      <TextInput
                        style={styles.input}
                        value={receiverPhone}
                        onChangeText={handleReceiverPhoneChange}
                        placeholder="Receiver phone"
                        placeholderTextColor={Colors.textLight}
                        keyboardType="phone-pad"
                      />
                      {showReceiverSuggestions && receiverSearchTarget === 'phone' && receiverSuggestions.length > 0 && (
                        <ScrollView style={[styles.suggestionsBox, { maxHeight: 180 }]} nestedScrollEnabled keyboardShouldPersistTaps="handled">
                          {receiverSuggestions.map((c, idx) => (
                            <TouchableOpacity key={c.phone + idx} style={styles.suggestionItem} onPress={() => selectReceiver(c)}>
                              <Ionicons name={c.id ? 'person' : 'person-outline'} size={16} color={Colors.primary} />
                              <View style={{ flex: 1, marginLeft: 8 }}>
                                <Text style={styles.suggestionName}>{c.name || 'Unknown'}</Text>
                                <Text style={styles.suggestionPhone}>{c.phone}{Number(c.credit_balance) > 0 ? ` • Owes ₹${Math.round(c.credit_balance)}` : ''}</Text>
                              </View>
                            </TouchableOpacity>
                          ))}
                        </ScrollView>
                      )}
                    </View>
                    <View style={styles.fieldHalf}>
                      <TextInput
                        style={styles.input}
                        value={receiverName}
                        onChangeText={handleReceiverNameChange}
                        placeholder="Receiver name"
                        placeholderTextColor={Colors.textLight}
                      />
                      {showReceiverSuggestions && receiverSearchTarget === 'name' && receiverSuggestions.length > 0 && (
                        <ScrollView style={[styles.suggestionsBox, { maxHeight: 180 }]} nestedScrollEnabled keyboardShouldPersistTaps="handled">
                          {receiverSuggestions.map((c, idx) => (
                            <TouchableOpacity key={c.phone + idx} style={styles.suggestionItem} onPress={() => selectReceiver(c)}>
                              <Ionicons name={c.id ? 'person' : 'person-outline'} size={16} color={Colors.primary} />
                              <View style={{ flex: 1, marginLeft: 8 }}>
                                <Text style={styles.suggestionName}>{c.name || 'Unknown'}</Text>
                                <Text style={styles.suggestionPhone}>{c.phone}{Number(c.credit_balance) > 0 ? ` • Owes ₹${Math.round(c.credit_balance)}` : ''}</Text>
                              </View>
                            </TouchableOpacity>
                          ))}
                        </ScrollView>
                      )}
                    </View>
                  </View>
                  {receiverHistory && (
                    <View style={[styles.customerHint, receiverId && styles.customerHintRegistered]}>
                      <Ionicons name="person-circle" size={16} color={receiverId ? Colors.success : Colors.primary} />
                      <Text style={[styles.customerHintText, receiverId && styles.customerHintTextRegistered]}>
                        {historyLine(receiverId ? '✓ Registered' : 'Returning', 'receiver', receiverHistory)}
                      </Text>
                    </View>
                  )}
                </>
              )}

              <Text style={styles.label}>Delivery Address *</Text>
              <SavedAddressChips
                customerId={customerId}
                receiverId={senderSameAsReceiver ? null : receiverId}
                onPick={setCustomerAddress}
              />
              <TextInput
                style={[styles.input, { minHeight: 60, textAlignVertical: 'top' }]}
                value={customerAddress}
                onChangeText={setCustomerAddress}
                placeholder="Full delivery address"
                placeholderTextColor={Colors.textLight}
                multiline
              />

              {needsDelivery && (
                <>
                  <Text style={styles.label}>Delivery Route (optional)</Text>
                  <RoutePicker value={routeId} onChange={setRouteId} locationId={selectedLocation} />
                </>
              )}

              <Text style={styles.label}>Sender Address (optional)</Text>
              <TextInput
                style={[styles.input, { minHeight: 44, textAlignVertical: 'top' }]}
                value={senderAddress}
                onChangeText={setSenderAddress}
                placeholder="Sender address"
                placeholderTextColor={Colors.textLight}
                multiline
              />

              <Text style={styles.label}>Message / Card Text (optional)</Text>
              <TextInput
                style={[styles.input, { minHeight: 60 }]}
                value={senderMessage}
                onChangeText={setSenderMessage}
                placeholder="Message for the recipient..."
                placeholderTextColor={Colors.textLight}
                multiline
              />
            </>
          )}

          <Text style={styles.label}>{needsDelivery ? 'Special Comment (optional)' : 'Order Notes / Instructions (optional)'}</Text>
          <TextInput
            style={[styles.input, { minHeight: 44 }]}
            value={orderNotes}
            onChangeText={setOrderNotes}
            placeholder={needsDelivery ? 'Any special comment for delivery slip...' : 'Special instructions for the overall order...'}
            placeholderTextColor={Colors.textLight}
            multiline
          />

          <Text style={styles.label}>Occasion (optional)</Text>
          <OccasionPicker value={occasion} onChange={setOccasion} />

          {showBuyerGstin ? (
            <>
              <Text style={styles.label}>Buyer GSTIN</Text>
              <TextInput
                style={styles.input}
                value={buyerGstin}
                onChangeText={(t) => setBuyerGstin(t.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 15))}
                placeholder="15 letters and numbers, like 07ABCDE1234F1Z5"
                placeholderTextColor={Colors.textLight}
                autoCapitalize="characters"
                maxLength={15}
                accessibilityLabel="Buyer GSTIN"
              />
              {buyerGstin.length > 0 && buyerGstin.length < 15 ? (
                <Text style={styles.billErrorText}>A GSTIN has 15 letters and numbers. {15 - buyerGstin.length} more to go.</Text>
              ) : null}
              <Text style={styles.label}>Business name (optional)</Text>
              <TextInput
                style={styles.input}
                value={buyerLegalName}
                onChangeText={setBuyerLegalName}
                placeholder="As registered for GST"
                placeholderTextColor={Colors.textLight}
              />
            </>
          ) : (
            <TouchableOpacity
              style={styles.addGstinLink}
              onPress={() => setShowBuyerGstin(true)}
              accessibilityRole="button"
              accessibilityLabel="Business bill, add buyer GSTIN"
            >
              <Ionicons name="business-outline" size={20} color={Colors.primary} />
              <Text style={styles.addGstinText}>Business bill? Add GSTIN</Text>
            </TouchableOpacity>
          )}

          <Text style={styles.label}>Voice note (optional)</Text>
          <VoiceNoteRecorder
            onRecorded={(uri, durationSeconds) => setPendingAttachments((prev) => [...prev, { uri, type: 'voice_note', durationSeconds }])}
          />
          {uploadedVoiceNotes.map((v) => (
            <View key={v.url} style={{ flexDirection: 'row', alignItems: 'center', gap: Spacing.sm }}>
              <View style={{ flex: 1 }}>
                <AttachmentVoiceRow attachment={{ file_url: v.url, duration_seconds: v.duration_seconds }} />
              </View>
              <TouchableOpacity
                onPress={() => setUploadedVoiceNotes((prev) => prev.filter((x) => x.url !== v.url))}
                accessibilityLabel="Remove this voice note"
                hitSlop={12}
              >
                <Ionicons name="trash-outline" size={22} color={Colors.error} />
              </TouchableOpacity>
            </View>
          ))}
          {pendingAttachments.map((a) => (
            <View key={a.uri} style={{ flexDirection: 'row', alignItems: 'center', gap: Spacing.sm }}>
              <Text style={[styles.attachmentNote, { flex: 1 }]}>
                🎤 Voice note recorded ({a.durationSeconds}s) — will attach when the order is placed
              </Text>
              <TouchableOpacity
                onPress={() => setPendingAttachments((prev) => prev.filter((x) => x.uri !== a.uri))}
                accessibilityLabel="Remove this voice note"
                hitSlop={8}
                style={{ minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
              >
                <Ionicons name="trash-outline" size={22} color={Colors.error} />
              </TouchableOpacity>
            </View>
          ))}
        </View>

        {/* ── Section 3: Items (moved below Customer) ── */}
        <View style={styles.section}>
          <View style={styles.sectionHeader}>
            <View style={styles.sectionIcon}>
              <Ionicons name="gift" size={20} color={Colors.primary} />
            </View>
            <Text style={styles.sectionTitle}>Items ({items.length})</Text>
            <TouchableOpacity
              style={styles.scanBtn}
              onPress={openScan}
              accessibilityRole="button"
              accessibilityLabel="Scan an item's QR code"
            >
              <Ionicons name="qr-code-outline" size={20} color={Colors.primary} />
              <Text style={styles.scanBtnText}>Scan</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.addItemBtn} onPress={addItem}>
              <Ionicons name="add-circle" size={20} color={Colors.white} />
              <Text style={styles.addItemBtnText}>Add Item</Text>
            </TouchableOpacity>
          </View>

          <TouchableOpacity
            style={styles.fromGalleryBtn}
            onPress={() => setShowStockPicker(true)}
            accessibilityRole="button"
            accessibilityLabel="Add an item from stock"
          >
            <Ionicons name="cube-outline" size={20} color={Colors.primary} />
            <Text style={styles.fromGalleryText}>From stock</Text>
          </TouchableOpacity>
          <StockPicker
            visible={showStockPicker}
            sellable
            title="Add from stock"
            locationId={scanLocationId}
            onPick={pickFromStock}
            onClose={() => setShowStockPicker(false)}
          />

          {canSellGallery(user?.role) && (
            <TouchableOpacity
              style={styles.fromGalleryBtn}
              onPress={() => setShowGalleryPicker(true)}
              accessibilityRole="button"
              accessibilityLabel="Add an item from the design gallery"
            >
              <Ionicons name="images-outline" size={20} color={Colors.primary} />
              <Text style={styles.fromGalleryText}>From gallery</Text>
            </TouchableOpacity>
          )}

          {items.length === 0 && (
            <View style={styles.emptyItems}>
              <Ionicons name="gift-outline" size={48} color={Colors.textLight} />
              <Text style={styles.emptyText}>No items yet — tap "Scan" or "Add Item" to start</Text>
              <TouchableOpacity
                style={styles.quickTagLink}
                onPress={() => navigation.navigate('QuickTag')}
                accessibilityRole="button"
              >
                <Ionicons name="pricetag-outline" size={18} color={Colors.primary} />
                <Text style={styles.quickTagLinkText}>Need a QR tag for something? Make a quick tag</Text>
              </TouchableOpacity>
            </View>
          )}

          {/* Newest item first, so a tap on "Add Item" shows the blank item right
              here instead of below the others. The cart itself keeps the order
              items were added in (bill, slip), and idx stays the cart index. */}
          {items.map((item, idx) => ({ item, idx })).reverse().map(({ item, idx }) => (
            <View key={idx} style={styles.itemCard}>
              <View style={styles.itemCardHeader}>
                <Text style={styles.itemNum}>#{idx + 1}</Text>
                <TouchableOpacity onPress={() => removeItem(idx)}>
                  <Ionicons name="trash-outline" size={20} color={Colors.error} />
                </TouchableOpacity>
              </View>

              {/* Product name / select base product */}
              <View style={styles.fieldRow}>
                <View style={{ flex: 2 }}>
                  <Text style={styles.label}>Product Name *</Text>
                  <TextInput
                    style={styles.input}
                    value={item.name}
                    onChangeText={(v) => updateItem(idx, 'name', v)}
                    autoFocus={idx === items.length - 1 && !item.name && !item.baseProduct}
                    placeholder="e.g. Custom Bouquet"
                    placeholderTextColor={Colors.textLight}
                  />
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginTop: 6 }} contentContainerStyle={{ gap: 6 }}>
                    {['Fresh Flowers', 'Bouquet', 'Bunch', 'Box', 'Basket', 'Vase', 'Garland', 'Arrangement'].map((sug) => (
                      <TouchableOpacity
                        key={sug}
                        style={{ backgroundColor: Colors.textLight + '10', paddingHorizontal: 10, paddingVertical: 4, borderRadius: 12, borderWidth: 1, borderColor: Colors.textLight + '30' }}
                        onPress={() => updateItem(idx, 'name', item.name && !item.name.endsWith(' ') ? `${item.name} ${sug}` : `${item.name || ''}${sug}`)}
                      >
                        <Text style={{ fontSize: 11, color: Colors.textSecondary }}>{sug}</Text>
                      </TouchableOpacity>
                    ))}
                  </ScrollView>
                </View>
                <TouchableOpacity
                  style={[styles.pickProductBtn, { alignSelf: 'flex-start', marginTop: 26 }]}
                  onPress={() => {
                    setEditingItemIdx(idx);
                    setProductSearch('');
                    fetchProducts('');
                    setShowProductPicker(true);
                  }}
                >
                  <Ionicons name="search" size={18} color={Colors.primary} />
                  <Text style={styles.pickProductText}>Pick</Text>
                </TouchableOpacity>
              </View>

              {item.baseProduct && (
                <View style={styles.baseProductTag}>
                  {item.baseProduct.image_url ? (
                    <Image source={{ uri: item.baseProduct.image_url }} style={{ width: 24, height: 24, borderRadius: 4 }} />
                  ) : (
                    <Ionicons name="gift" size={16} color={Colors.primary} />
                  )}
                  <Text style={styles.baseProductTagText}>Based on: {item.baseProduct.name}</Text>
                </View>
              )}
              {item.baseVariant && (
                <View style={styles.baseProductTag}>
                  <Ionicons name="cube-outline" size={16} color={Colors.primary} />
                  <Text style={styles.baseProductTagText}>From stock: {item.baseVariant.name} — comes off the stock count</Text>
                </View>
              )}

              {/* Price + Quantity */}
              <View style={styles.fieldRow}>
                <View style={styles.fieldHalf}>
                  <Text style={styles.label}>Price (₹) *</Text>
                  <TextInput
                    style={styles.input}
                    value={item.price}
                    onChangeText={(v) => updateItem(idx, 'price', v)}
                    placeholder="0"
                    placeholderTextColor={Colors.textLight}
                    keyboardType="numeric"
                  />
                </View>
                <View style={styles.fieldHalf}>
                  <Text style={styles.label}>Qty</Text>
                  <View style={styles.qtyRow}>
                    <TouchableOpacity
                      style={styles.qtyBtn}
                      onPress={() => updateItem(idx, 'quantity', String(Math.max(1, (parseInt(item.quantity) || 1) - 1)))}
                    >
                      <Ionicons name="remove" size={20} color={Colors.primary} />
                    </TouchableOpacity>
                    <TextInput
                      style={[styles.input, { textAlign: 'center', flex: 1 }]}
                      value={item.quantity}
                      onChangeText={(v) => updateItem(idx, 'quantity', v)}
                      keyboardType="numeric"
                    />
                    <TouchableOpacity
                      style={styles.qtyBtn}
                      onPress={() => updateItem(idx, 'quantity', String((parseInt(item.quantity) || 1) + 1))}
                    >
                      <Ionicons name="add" size={20} color={Colors.primary} />
                    </TouchableOpacity>
                  </View>
                </View>
              </View>

              <View style={styles.fieldRow}>
                <View style={styles.fieldHalf}>
                  <Text style={styles.label}>Tax (%)</Text>
                  <TextInput
                    style={styles.input}
                    value={String(resolveItemTaxRate(item))}
                    onChangeText={(v) => {
                      setItems((prev) => prev.map((it, i) => (
                        i === idx ? { ...it, tax_rate: v, tax_percentage: v } : it
                      )));
                    }}
                    placeholder="0"
                    placeholderTextColor={Colors.textLight}
                    keyboardType="numeric"
                  />
                </View>
                <View style={styles.fieldHalf}>
                  <Text style={styles.label}>Tax Amount</Text>
                  <View style={[styles.input, { justifyContent: 'center' }]}>
                    <Text style={{ fontSize: FontSize.sm, color: Colors.text, fontWeight: '600' }}>
                      ₹{Number(getItemTaxAmount(item)).toFixed(2)}
                    </Text>
                  </View>
                </View>
              </View>

              {/* HSN printed on the bill: the product's own, or the shop
                  default for a custom item. Change it only if it is wrong. */}
              <View style={styles.fieldRow}>
                <View style={styles.fieldHalf}>
                  <Text style={styles.label}>HSN code</Text>
                  <TextInput
                    style={styles.input}
                    value={resolveItemHsn(item)}
                    onChangeText={(v) => updateItem(idx, 'hsn_code', v.replace(/\D/g, '').slice(0, 8))}
                    placeholder="Like 0603"
                    placeholderTextColor={Colors.textLight}
                    keyboardType="number-pad"
                    maxLength={8}
                    accessibilityLabel="HSN code"
                  />
                </View>
                <View style={styles.fieldHalf} />
              </View>

              {/* Fulfill From Stock Toggle */}
              {orderType === 'walk_in' && item.baseProduct && (item.baseProduct.ready_qty > 0 || item.baseProduct.stock_quantity > 0) && !item.special_instructions && (
                <TouchableOpacity
                  style={{
                    flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start',
                    marginTop: 8, paddingVertical: 4, paddingHorizontal: 10, borderRadius: 12,
                    backgroundColor: item.fulfill_from_stock ? Colors.success + '15' : Colors.textLight + '10',
                    borderWidth: 1, borderColor: item.fulfill_from_stock ? Colors.success + '40' : Colors.textLight + '30',
                    gap: 4
                  }}
                  onPress={() => updateItem(idx, 'fulfill_from_stock', !item.fulfill_from_stock)}
                >
                  <Ionicons
                    name={item.fulfill_from_stock ? 'checkmark-circle' : 'cube-outline'}
                    size={14}
                    color={item.fulfill_from_stock ? Colors.success : Colors.textSecondary}
                  />
                  <Text style={{ fontSize: 11, fontWeight: '600', color: item.fulfill_from_stock ? Colors.success : Colors.textSecondary }}>
                    {item.fulfill_from_stock ? 'From Stock' : 'Use Stock?'}
                  </Text>
                </TouchableOpacity>
              )}

              {/* Materials */}
              {!item.baseVariant && (
              <View style={styles.materialsSection}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                  <Text style={styles.label}>Materials Used</Text>
                  <TouchableOpacity onPress={() => addMaterialToItem(idx)} style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                    <Ionicons name="add-circle-outline" size={16} color={Colors.primary} />
                    <Text style={{ fontSize: 12, color: Colors.primary, fontWeight: '600' }}>Add</Text>
                  </TouchableOpacity>
                </View>
                {item.materials.map((m, matIdx) => (
                  <View key={matIdx} style={styles.materialRow}>
                    <TouchableOpacity
                      style={[styles.input, { flex: 2, justifyContent: 'center' }]}
                      onPress={() => openMaterialPicker(idx, matIdx)}
                    >
                      <Text style={{ color: m.material_id ? Colors.text : Colors.textLight, fontSize: FontSize.sm }}>
                        {m.name || 'Select...'}
                      </Text>
                    </TouchableOpacity>
                    <TextInput
                      style={[styles.input, { flex: 1 }]}
                      value={m.qty}
                      onChangeText={(v) => updateItemMaterial(idx, matIdx, 'qty', v)}
                      placeholder="Qty"
                      placeholderTextColor={Colors.textLight}
                      keyboardType="numeric"
                    />
                    <TouchableOpacity onPress={() => removeMaterialFromItem(idx, matIdx)}>
                      <Ionicons name="close-circle" size={20} color={Colors.error} />
                    </TouchableOpacity>
                  </View>
                ))}
              </View>
              )}

              {/* Special Instructions & Image */}
              <View style={[styles.fieldRow, { flexWrap: 'nowrap', alignItems: 'center' }]}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.label}>Special Instructions (Optional)</Text>
                  <TextInput
                    style={styles.input}
                    value={item.special_instructions}
                    onChangeText={(v) => updateItem(idx, 'special_instructions', v)}
                    placeholder="Notes for production..."
                    placeholderTextColor={Colors.textLight}
                  />
                </View>
                <Pressable
                  style={({ pressed }) => [
                    styles.pickProductBtn,
                    {
                      minWidth: 90,
                      marginLeft: 10,
                      justifyContent: 'center',
                      height: 50,
                      marginTop: 10,
                      zIndex: 1000,
                      opacity: pressed ? 0.6 : 1,
                      borderWidth: 1,
                      borderColor: Colors.primary + '30',
                      backgroundColor: pressed ? Colors.primary + '25' : Colors.primary + '15'
                    }
                  ]}
                  onPress={() => pickImage(idx)}
                  hitSlop={15}
                >
                  {item.image_url ? (
                    <Image source={{ uri: item.image_url }} style={{ width: 40, height: 40, borderRadius: 4 }} />
                  ) : (
                    <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                      <Ionicons name="camera-outline" size={24} color={Colors.primary} />
                      <Text style={[styles.pickProductText, { marginLeft: 6 }]}>Photo</Text>
                    </View>
                  )}
                </Pressable>
                <Pressable
                  style={({ pressed }) => [
                    styles.pickProductBtn,
                    {
                      minWidth: 50,
                      marginLeft: 8,
                      justifyContent: 'center',
                      height: 50,
                      marginTop: 10,
                      opacity: pressed ? 0.6 : 1,
                      borderWidth: 1,
                      borderColor: Colors.primary + '30',
                      backgroundColor: pressed ? Colors.primary + '25' : Colors.primary + '15'
                    }
                  ]}
                  onPress={() => setItemVoiceModalIdx(idx)}
                  hitSlop={15}
                >
                  <Ionicons name="mic-outline" size={22} color={Colors.primary} />
                  {((item.pendingAttachments || []).length + (item.uploadedVoiceNotes || []).length) > 0 && (
                    <View style={styles.itemVoiceBadge}>
                      <Text style={styles.itemVoiceBadgeText}>{(item.pendingAttachments || []).length + (item.uploadedVoiceNotes || []).length}</Text>
                    </View>
                  )}
                </Pressable>
              </View>

              {/* Item total */}
              <View style={styles.itemTotal}>
                <View style={{ flex: 1, paddingRight: 8 }}>
                  <Text style={styles.itemTotalLabel}>Item Total</Text>
                  <Text style={styles.itemTaxMeta}>
                    Tax {resolveItemTaxRate(item).toFixed(2)}% • ₹{Number(getItemTaxAmount(item)).toFixed(2)}
                  </Text>
                </View>
                <Text style={styles.itemTotalValue}>₹{Number(getItemGrossTotal(item)).toFixed(2)}</Text>
              </View>
            </View>
          ))}
        </View>

        {/* ── Section 4: Payment & Totals ── */}
        <View style={styles.section}>
          <View style={styles.sectionHeader}>
            <View style={styles.sectionIcon}>
              <Ionicons name="cash" size={20} color={Colors.primary} />
            </View>
            <Text style={styles.sectionTitle}>Payment & Charges</Text>
          </View>

          <View style={styles.fieldRow}>
            {needsDelivery && (
              <View style={styles.fieldHalf}>
                <Text style={styles.label}>Delivery Charge (₹)</Text>
                <TextInput
                  style={styles.input}
                  value={deliveryCharges}
                  onChangeText={setDeliveryCharges}
                  placeholder="0"
                  placeholderTextColor={Colors.textLight}
                  keyboardType="numeric"
                />
              </View>
            )}
            <View style={styles.fieldHalf}>
              <Text style={styles.label}>Discount ({discountType === 'fixed' ? '₹' : '%'})</Text>
              <View style={{ flexDirection: 'row', gap: 4 }}>
                <TextInput
                  style={[styles.input, { flex: 1 }]}
                  value={discountValue}
                  onChangeText={setDiscountValue}
                  placeholder="0"
                  placeholderTextColor={Colors.textLight}
                  keyboardType="numeric"
                />
                <TouchableOpacity
                  style={[styles.discToggle, { backgroundColor: Colors.surfaceAlt }]}
                  onPress={() => setDiscountType(discountType === 'fixed' ? 'percentage' : 'fixed')}
                >
                  <Text style={{ fontSize: 16, fontWeight: '700', color: Colors.primary }}>
                    {discountType === 'fixed' ? '₹' : '%'}
                  </Text>
                </TouchableOpacity>
              </View>
            </View>
          </View>

          <Text style={styles.taxHint}>Tax is calculated from each product's configured tax rate.</Text>

          <View style={styles.divider} />

          {checkoutMode === 'online' && (
            <View style={{ marginBottom: Spacing.sm }}>
              <Text style={styles.label}>Priority</Text>
              <TouchableOpacity
                style={[styles.orderTypeBtn, { paddingVertical: 8, minWidth: 80, minHeight: 44, flex: 0, alignSelf: 'flex-start' }, rush && { backgroundColor: Colors.primary, borderColor: Colors.primary }]}
                onPress={() => setRush((r) => !r)}
                accessibilityRole="button"
                accessibilityState={{ selected: rush }}
              >
                <Ionicons name="flash-outline" size={20} color={rush ? '#fff' : Colors.primary} />
                <Text style={{ fontSize: 13, fontWeight: '600', color: rush ? '#fff' : Colors.textSecondary }}>Rush</Text>
              </TouchableOpacity>
            </View>
          )}

          <Text style={styles.label}>Payment Mode</Text>
          <View style={[styles.orderTypeRow, { flexWrap: 'wrap', gap: 8 }]}>
            {[
              // Phone & online: nothing taken now. On a delivery the rider
              // collects it (the same as COD); on a pickup, at the counter.
              { key: 'later', label: 'Not paid yet', icon: 'hourglass-outline', hidden: checkoutMode !== 'online' || orderType === 'walk_in' },
              // Nothing is paid and nobody collects: the counter or the owner takes it.
              { key: 'open', label: 'Counter or owner', icon: 'storefront-outline', hidden: checkoutMode !== 'online' || orderType === 'walk_in' },
              { key: 'pay_now', label: 'Pay Now', icon: 'cash-outline' },
              { key: 'cod', label: 'COD', icon: 'bicycle-outline', hidden: !needsDelivery || checkoutMode === 'online' },
              { key: 'credit', label: 'Credit', icon: 'time-outline' },
              { key: 'partial', label: 'Partial', icon: 'pie-chart-outline', hidden: orderType === 'walk_in' },
            ].filter(m => !m.hidden).map(m => (
              <TouchableOpacity
                key={m.key}
                style={[styles.orderTypeBtn, { paddingVertical: 8, minWidth: 80, flex: 0 }, paymentMode === m.key && { backgroundColor: Colors.primary, borderColor: Colors.primary }]}
                onPress={() => setPaymentMode(m.key)}
              >
                <Ionicons name={m.icon} size={20} color={paymentMode === m.key ? '#fff' : Colors.primary} />
                <Text style={{ fontSize: 13, fontWeight: '600', color: paymentMode === m.key ? '#fff' : Colors.textSecondary }}>{m.label}</Text>
              </TouchableOpacity>
            ))}
          </View>

          {paymentMode === 'partial' && (
            <View style={{ marginTop: Spacing.sm }}>
              <Text style={styles.label}>Advance Payment (₹)</Text>
              <TextInput
                style={styles.input}
                value={advanceAmount}
                onChangeText={setAdvanceAmount}
                placeholder="Enter advance amount"
                placeholderTextColor={Colors.textLight}
                keyboardType="numeric"
              />
              {parseFloat(advanceAmount) > 0 && (
                <Text style={[styles.label, { color: Colors.warning, marginTop: 4 }]}>
                  Balance ₹{Number(totals.finalTotal - (parseFloat(advanceAmount) || 0)).toFixed(0)} to be collected later
                </Text>
              )}
            </View>
          )}

          {(paymentMode === 'pay_now' || paymentMode === 'partial') && (

            <>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: Spacing.sm }}>
                <Text style={styles.label}>Payment Method</Text>
                <TouchableOpacity onPress={() => setEnableSplitPayment(!enableSplitPayment)}>
                  <Text style={{ fontSize: 12, color: Colors.primary, fontWeight: '700' }}>
                    {enableSplitPayment ? 'Single Payment' : '+ Split Payment'}
                  </Text>
                </TouchableOpacity>
              </View>

              {!enableSplitPayment ? (
                <View style={[styles.orderTypeRow, { marginTop: 4 }]}>
                  {['cash', 'card', 'upi'].map(m => (
                    <TouchableOpacity
                      key={m}
                      style={[styles.payMethodBtn, paymentMethod === m && styles.payMethodBtnActive]}
                      onPress={() => setPaymentMethod(m)}
                    >
                      <Ionicons
                        name={m === 'cash' ? 'cash-outline' : m === 'card' ? 'card-outline' : 'phone-portrait-outline'}
                        size={18}
                        color={paymentMethod === m ? Colors.white : Colors.textSecondary}
                      />
                      <Text style={[styles.payMethodText, paymentMethod === m && styles.payMethodTextActive]}>
                        {m.toUpperCase()}
                      </Text>
                    </TouchableOpacity>
                  ))}
                </View>
              ) : (
                <View style={{ gap: 8, marginTop: 4 }}>
                  {payments.map((pmt, pIdx) => (
                    <View key={pIdx} style={[styles.fieldRow, { alignItems: 'center' }]}>
                      <View style={{ width: 80 }}>
                        <TouchableOpacity
                          style={styles.input}
                          onPress={() => {
                            const newP = [...payments];
                            const methods = ['cash', 'card', 'upi'];
                            const curIdx = methods.indexOf(pmt.method);
                            newP[pIdx].method = methods[(curIdx + 1) % 3];
                            setPayments(newP);
                          }}
                        >
                          <Text style={{ fontSize: 12, textAlign: 'center' }}>{(pmt.method || 'cash').toUpperCase()}</Text>
                        </TouchableOpacity>
                      </View>
                      <TextInput
                        style={[styles.input, { flex: 1 }]}
                        value={pmt.amount}
                        onChangeText={(v) => {
                          const newP = [...payments];
                          newP[pIdx].amount = v;
                          setPayments(newP);
                        }}
                        placeholder="Amount"
                        keyboardType="numeric"
                      />
                      {payments.length > 1 && (
                        <TouchableOpacity onPress={() => setPayments(payments.filter((_, i) => i !== pIdx))}>
                          <Ionicons name="trash-outline" size={20} color={Colors.error} />
                        </TouchableOpacity>
                      )}
                    </View>
                  ))}
                  <TouchableOpacity
                    style={{ alignSelf: 'flex-start' }}
                    onPress={() => setPayments([...payments, { method: 'card', amount: '', reference: '' }])}
                  >
                    <Text style={{ fontSize: 12, color: Colors.primary }}>+ Add Another Method</Text>
                  </TouchableOpacity>
                </View>
              )}

              {paymentMethod !== 'cash' && !enableSplitPayment && (
                <TextInput
                  style={[styles.input, { marginTop: Spacing.xs }]}
                  value={paymentReference}
                  onChangeText={setPaymentReference}
                  placeholder="Ref / Transaction ID (optional)"
                  placeholderTextColor={Colors.textLight}
                />
              )}
            </>
          )}

          {paymentMode === 'later' && (
            <View style={[styles.customerHint, { backgroundColor: Colors.warning + '15' }]}>
              <Ionicons name="information-circle" size={16} color={Colors.warning} />
              <Text style={styles.customerHintText}>
                {leftToPay === 0
                  ? 'Paid in full to the owner — nothing to collect.'
                  : needsDelivery
                    ? `Not paid yet. The rider collects ₹${leftToPay.toFixed(0)} on delivery unless it is paid before.`
                    : `Not paid yet. Collect ₹${leftToPay.toFixed(0)} when the order is picked up.`}
              </Text>
            </View>
          )}

          {paymentMode === 'open' && (
            <View style={[styles.customerHint, { backgroundColor: Colors.warning + '15' }]}>
              <Ionicons name="information-circle" size={16} color={Colors.warning} />
              <Text style={styles.customerHintText}>
                {leftToPay === 0
                  ? 'Paid in full to the owner — nothing to collect.'
                  : `Not paid yet. The counter or the owner takes ₹${leftToPay.toFixed(0)} — no rider collection and no dues.`}
              </Text>
            </View>
          )}

          {showOwnerPasteFields && (
            <View style={{ marginTop: Spacing.sm }}>
              <VendorFields
                vendors={vendors}
                setVendors={setVendors}
                vendorId={vendorId}
                setVendorId={setVendorId}
                vendorName={vendorName}
                setVendorName={setVendorName}
                vendorOrderRef={vendorOrderRef}
                setVendorOrderRef={setVendorOrderRef}
              />
              <AdvanceFields
                expanded
                amount={ownerAdvanceAmount}
                setAmount={setOwnerAdvanceAmount}
                method={ownerAdvanceMethod}
                setMethod={setOwnerAdvanceMethod}
                paidInFull={paidInFull}
                onPaidInFullChange={setPaidInFull}
                total={totals.finalTotal}
              />
            </View>
          )}

          {paymentMode === 'cod' && (
            <View style={[styles.customerHint, { backgroundColor: Colors.warning + '15' }]}>
              <Ionicons name="information-circle" size={16} color={Colors.warning} />
              <Text style={styles.customerHintText}>Amount will be collected on delivery.</Text>
            </View>
          )}

          {paymentMode === 'credit' && (
            <View style={[styles.customerHint, { backgroundColor: Colors.error + '15' }]}>
              <Ionicons name="alert-circle" size={16} color={Colors.error} />
              <Text style={styles.customerHintText}>Sale will be added to customer credit.</Text>
            </View>
          )}

          <View style={styles.grandTotalBox}>
            <View style={styles.summaryLine}>
              <Text style={styles.summaryLabel}>Items</Text>
              <Text style={styles.summaryValue}>₹{Number(totals.itemsTotal).toFixed(2)}</Text>
            </View>
            {totals.discountAmount > 0 && (
              <View style={styles.summaryLine}>
                <Text style={styles.summaryLabel}>Discount</Text>
                <Text style={styles.summaryValue}>-₹{Number(totals.discountAmount).toFixed(2)}</Text>
              </View>
            )}
            {needsDelivery && (
              <View style={styles.summaryLine}>
                <Text style={styles.summaryLabel}>Delivery</Text>
                <Text style={styles.summaryValue}>+₹{Number(totals.delivery).toFixed(2)}</Text>
              </View>
            )}
            {totals.roundOff !== 0 && (
              <View style={styles.summaryLine}>
                <Text style={styles.summaryLabel}>Round off</Text>
                <Text style={styles.summaryValue}>{totals.roundOff > 0 ? '+' : '-'}₹{Math.abs(totals.roundOff).toFixed(2)}</Text>
              </View>
            )}
            <View style={[styles.divider, { marginVertical: Spacing.sm }]} />
            <View style={styles.grandTotalRow}>
              <Text style={styles.grandTotalLabel}>Grand Total</Text>
              <Text style={styles.grandTotalValue}>₹{Number(totals.finalTotal).toFixed(2)}</Text>
            </View>
            <Text style={styles.gstIncludedText}>Includes GST ₹{Number(totals.taxTotal).toFixed(2)}</Text>
            {totals.billError ? (
              <Text style={styles.billErrorText}>{totals.billError} Lower the discount to place this order.</Text>
            ) : null}
          </View>

          {duesCollect.enabled && customerId && customerHistory?.credit_balance > 0 && !duesAmountError(customerHistory.credit_balance, duesCollect) && (() => {
            const dues = Math.round((parseFloat(duesCollect.amount) || 0) * 100) / 100;
            let nowPaid = 0;
            if (paymentMode === 'pay_now') {
              nowPaid = enableSplitPayment
                ? payments.reduce((sum, p) => sum + (parseFloat(p.amount) || 0), 0)
                : Math.round(Number(totals.finalTotal || 0) * 100) / 100;
            } else if (paymentMode === 'partial') {
              nowPaid = Math.round((parseFloat(advanceAmount) || 0) * 100) / 100;
            }
            const orderParts = nowPaid <= 0 ? []
              : enableSplitPayment
                ? payments.map((p) => ({ method: p.method, amount: parseFloat(p.amount) || 0 }))
                : [{ method: paymentMethod, amount: nowPaid }];
            const take = takeNowSummary(orderParts, dues, duesCollect.method === 'upi' ? 'upi' : 'cash');
            return (
              <View style={{ marginTop: Spacing.sm }}>
                <Text style={{ fontSize: FontSize.md, color: Colors.textSecondary }}>Old dues: ₹{dues.toFixed(2)}</Text>
                <Text style={{ fontSize: FontSize.lg, fontWeight: '800', color: Colors.text }}>{take.total}</Text>
                {take.detail ? <Text style={{ fontSize: FontSize.md, fontWeight: '700', color: Colors.text }}>{take.detail}</Text> : null}
              </View>
            );
          })()}

          <TouchableOpacity
            style={[styles.checkRow, { marginTop: Spacing.md }]}
            onPress={() => setSkipAssignment(!skipAssignment)}
          >
            <Ionicons name={skipAssignment ? 'checkbox' : 'square-outline'} size={24} color={skipAssignment ? Colors.primary : Colors.textLight} />
            <Text style={styles.checkLabel}>Auto-Complete Out-of-Stock Items (Skip Assignment)</Text>
          </TouchableOpacity>

          {!skipAssignment && employees.length > 0 && (
            <View style={{ marginTop: Spacing.md }}>
              <Text style={styles.label}>Assign Production To (Optional)</Text>
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
                {employees.map(emp => (
                  <TouchableOpacity
                    key={emp.id}
                    style={[
                      styles.orderTypeBtn,
                      { flex: 0, paddingHorizontal: 16, minHeight: 44, paddingVertical: 8 },
                      assignedTo === emp.id && { backgroundColor: Colors.primary, borderColor: Colors.primary }
                    ]}
                    onPress={() => setAssignedTo(assignedTo === emp.id ? null : emp.id)}
                  >
                    <Text style={{ fontSize: 13, fontWeight: '600', color: assignedTo === emp.id ? '#fff' : Colors.textSecondary }}>
                      {emp.name}
                    </Text>
                  </TouchableOpacity>
                ))}
              </ScrollView>
            </View>
          )}

          <View style={styles.draftActionsRow}>
            <TouchableOpacity
              style={[styles.draftActionBtn, (savingDraft || submitting) && { opacity: 0.6 }]}
              onPress={handleSaveDraft}
              disabled={savingDraft || submitting}
            >
              {savingDraft ? <ActivityIndicator color={Colors.primary} size="small" /> : <Ionicons name="save-outline" size={16} color={Colors.primary} />}
              <Text style={styles.draftActionText}>{activeDraftId ? 'Update Draft' : 'Save Draft'}</Text>
            </TouchableOpacity>
          </View>

          <DiscountApprovalModal
            visible={!!discountOk}
            message={discountOk?.message}
            error={discountOk?.error}
            discountText={discountType === 'percentage' ? `${discountValue}% off` : `₹${discountValue} off`}
            busy={submitting}
            onApprove={(code, pin) => {
              discountOverrideRef.current = { employee_code: code, pin };
              setDiscountOk((cur) => (cur ? { ...cur, error: '' } : cur));
              guardSubmit(handlePlaceOrder)();
            }}
            onCancel={() => { discountOverrideRef.current = null; setDiscountOk(null); }}
          />
          {submitErrors.length > 0 && (
            <View style={styles.submitErrorsBox}>
              <Text style={styles.submitErrorsTitle}>Please fix the following before submitting:</Text>
              {submitErrors.map((msg, idx) => (
                <Text key={`${idx}-${msg}`} style={styles.submitErrorItem}>• {msg}</Text>
              ))}
            </View>
          )}

          <SoldByPicker locationId={selectedLocation} value={soldBy} onChange={setSoldBy} />

          <TouchableOpacity
            style={[styles.placeOrderBtn, submitting && { opacity: 0.6 }]}
            onPress={guardSubmit(handlePlaceOrder)}
            disabled={submitting}
          >
            {submitting ? (
              <ActivityIndicator color="#fff" />
            ) : (
              <>
                <Ionicons name="checkmark-done-circle" size={24} color="#fff" />
                <Text style={styles.placeOrderText}>Confirm & Finish Order</Text>
              </>
            )}
          </TouchableOpacity>
        </View>

        <View style={{ height: 40 }} />
      </ScrollView>

      <Modal visible={draftPickerVisible} transparent animationType="slide" onRequestClose={() => setDraftPickerVisible(false)}>
        {/* onTouchStart: RN Modal mounts into its own native root, so touches
            here never reach RootNavigator's idle-timer wrapper — without this,
            picking items/drafts here for 3+ minutes would idle-lock mid-order. */}
        <View style={styles.modalOverlay} onTouchStart={bumpActivity}>
          <View style={[styles.modalCard, { alignSelf: 'center', paddingBottom: Platform.OS === 'ios' ? 40 : 20 }]}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>Saved Drafts</Text>
              <TouchableOpacity onPress={() => setDraftPickerVisible(false)}>
                <Ionicons name="close" size={24} color={Colors.text} />
              </TouchableOpacity>
            </View>
            {draftsLoading ? (
              <View style={styles.draftLoader}>
                <ActivityIndicator color={Colors.primary} />
              </View>
            ) : (
              <ScrollView style={{ maxHeight: 360 }}>
                {drafts.length === 0 ? (
                  <Text style={{ textAlign: 'center', color: Colors.textLight, padding: 20 }}>No saved drafts</Text>
                ) : drafts.map((item) => (
                  <View key={item.id} style={styles.draftItemCard}>
                    <TouchableOpacity style={{ flex: 1 }} onPress={() => handleResumeDraft(item.id)}>
                      <Text style={styles.draftItemTitle}>{item.customer_name || 'Unnamed Draft'}</Text>
                      <Text style={styles.draftItemMeta}>{(item.order_type || 'walk_in').replace('_', ' ')} • {item.item_count || 0} items • ₹{Number(item.grand_total || 0).toFixed(2)}</Text>
                    </TouchableOpacity>
                    <TouchableOpacity onPress={() => handleDeleteDraft(item.id)}>
                      <Ionicons name="trash-outline" size={18} color={Colors.error} />
                    </TouchableOpacity>
                  </View>
                ))}
              </ScrollView>
            )}
          </View>
        </View>
      </Modal>

      <GalleryPickerSheet visible={showGalleryPicker} onClose={() => setShowGalleryPicker(false)} onPick={addGalleryDesign} />

      {/* ── Scan to add ── */}
      <ScanAddModal
        visible={showScan}
        onClose={() => setShowScan(false)}
        locationId={scanLocationId}
        onAdd={handleScanAdd}
        onFindByName={findByNameFromScan}
      />

      {/* ── Size / typed price for a picked product (same sheet as Scan) ── */}
      <SizeOrPriceSheet
        asModal
        pending={pickSheet}
        onPickOption={(o) => commitPickSheet({ option: o })}
        onSubmitPrice={(price) => commitPickSheet({ price })}
        onCancel={cancelPickSheet}
      />

      {/* ── Product Picker Modal ── */}
      <Modal visible={showProductPicker} transparent animationType="slide">
        {/* onTouchStart: RN Modal mounts into its own native root, so touches
            here never reach RootNavigator's idle-timer wrapper — without this,
            picking items/drafts here for 3+ minutes would idle-lock mid-order. */}
        <View style={styles.modalOverlay} onTouchStart={bumpActivity}>
          <KeyboardAvoidingView
            behavior={Platform.OS === 'ios' ? 'padding' : undefined}
            style={{ width: '100%', alignItems: 'center' }}
          >
            <View style={[styles.modalCard, { paddingBottom: Platform.OS === 'ios' ? 40 : 20 }]}>
              <View style={styles.modalHeader}>
                <Text style={styles.modalTitle}>Select Product</Text>
                <TouchableOpacity onPress={() => setShowProductPicker(false)}>
                  <Ionicons name="close" size={24} color={Colors.text} />
                </TouchableOpacity>
              </View>
              <View style={styles.searchRow}>
                <Ionicons name="search" size={18} color={Colors.textLight} />
                <TextInput
                  style={styles.searchInput}
                  value={productSearch}
                  onChangeText={(v) => {
                    setProductSearch(v);
                    if (searchTimer.current) clearTimeout(searchTimer.current);
                    searchTimer.current = setTimeout(() => {
                      fetchProducts(v);
                    }, 300);
                  }}
                  placeholder="Search products..."
                  placeholderTextColor={Colors.textLight}
                  autoFocus
                />
              </View>
              <ScrollView style={{ maxHeight: 400 }}>
                {products.map(p => (
                  <TouchableOpacity
                    key={p.id}
                    style={styles.productPickItem}
                    onPress={() => addFromProduct(p, editingItemIdx)}
                  >
                    <View style={styles.productPickIcon}>
                      {p.image_url ? (
                        <Image source={{ uri: p.image_url }} style={{ width: 40, height: 40, borderRadius: 8 }} />
                      ) : (
                        <Ionicons name="gift" size={22} color={Colors.primary} />
                      )}
                    </View>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.productPickName}>{p.name}</Text>
                      <Text style={styles.productPickPrice}>₹{Number(p.selling_price || 0).toFixed(0)}</Text>
                    </View>
                    <Ionicons name="add-circle" size={24} color={Colors.success} />
                  </TouchableOpacity>
                ))}
                {products.length === 0 && (
                  <Text style={styles.emptyText}>No products found</Text>
                )}
              </ScrollView>
            </View>
          </KeyboardAvoidingView>
        </View>
      </Modal>

      {/* Material Picker Modal */}
      <Modal visible={showMaterialPicker} animationType="slide" transparent>
        {/* onTouchStart: RN Modal mounts into its own native root, so touches
            here never reach RootNavigator's idle-timer wrapper — without this,
            picking items/drafts here for 3+ minutes would idle-lock mid-order. */}
        <View style={styles.modalOverlay} onTouchStart={bumpActivity}>
          <KeyboardAvoidingView
            behavior={Platform.OS === 'ios' ? 'padding' : undefined}
            style={{ width: '100%', alignItems: 'center' }}
          >
            <View style={[styles.modalCard, { paddingBottom: Platform.OS === 'ios' ? 40 : 20 }]}>
              <View style={styles.modalHeader}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                  <View style={[styles.sectionIcon, { width: 32, height: 32 }]}>
                    <Ionicons name="leaf-outline" size={18} color={Colors.primary} />
                  </View>
                  <Text style={styles.modalTitle}>Select Material</Text>
                </View>
                <TouchableOpacity onPress={() => setShowMaterialPicker(false)} style={styles.closeBtn}>
                  <Ionicons name="close" size={22} color={Colors.text} />
                </TouchableOpacity>
              </View>

              <View style={styles.searchRow}>
                <Ionicons name="search" size={18} color={Colors.textLight} />
                <TextInput
                  style={styles.searchInput}
                  value={materialSearch}
                  onChangeText={setMaterialSearch}
                  placeholder="Search materials by name..."
                  placeholderTextColor={Colors.textLight}
                  autoFocus
                />
              </View>

              <ScrollView style={{ maxHeight: 400 }} showsVerticalScrollIndicator={false}>
                <View style={{ gap: 8 }}>
                  {allMaterials
                    .filter(m => {
                      const searchMatches = m.name.toLowerCase().includes(materialSearch.toLowerCase());
                      const item = items[editingItemIdx];
                      const alreadySelected = item?.materials.some((qm, qi) => qi !== editingMaterialIdx && qm.material_id === m.id);
                      return searchMatches && !alreadySelected;
                    })
                    .slice(0, 50)
                    .map(m => (
                      <TouchableOpacity
                        key={m.id}
                        style={styles.materialPickCard}
                        onPress={() => {
                          selectMaterialForItem(editingItemIdx, editingMaterialIdx, m);
                          setShowMaterialPicker(false);
                        }}
                      >
                        <View style={styles.materialIconBox}>
                          <Ionicons name="apps-outline" size={20} color={Colors.primary} />
                        </View>
                        <View style={{ flex: 1 }}>
                          <Text style={styles.materialPickName}>{m.name}</Text>
                          <Text style={styles.materialPickCategory}>{m.category_name || 'General Material'}</Text>
                        </View>
                        <View style={styles.addCircle}>
                          <Ionicons name="add" size={20} color={Colors.primary} />
                        </View>
                      </TouchableOpacity>
                    ))}
                </View>
                {allMaterials.filter(m => m.name.toLowerCase().includes(materialSearch.toLowerCase())).length === 0 && (
                  <View style={{ alignItems: 'center', paddingVertical: 40 }}>
                    <Ionicons name="search-outline" size={40} color={Colors.textLight} />
                    <Text style={[styles.emptyText, { marginTop: 8 }]}>No matching materials found</Text>
                  </View>
                )}
              </ScrollView>
            </View>
          </KeyboardAvoidingView>
        </View>
      </Modal>

      {/* Per-item voice note — one small modal reused for whichever item's mic icon was tapped. */}
      <Modal visible={itemVoiceModalIdx !== null} transparent animationType="slide" onRequestClose={() => setItemVoiceModalIdx(null)}>
        <View style={styles.modalOverlay} onTouchStart={bumpActivity}>
          <View style={[styles.modalCard, { minHeight: undefined, paddingBottom: Platform.OS === 'ios' ? 40 : 20 }]}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>
                Voice note for {itemVoiceModalIdx !== null ? (items[itemVoiceModalIdx]?.name || 'this item') : ''}
              </Text>
              <TouchableOpacity onPress={() => setItemVoiceModalIdx(null)} style={styles.closeBtn}>
                <Ionicons name="close" size={22} color={Colors.text} />
              </TouchableOpacity>
            </View>
            {itemVoiceModalIdx !== null && (
              <>
                <VoiceNoteRecorder
                  onRecorded={(uri, durationSeconds) => addItemVoiceNote(itemVoiceModalIdx, uri, durationSeconds)}
                />
                {(items[itemVoiceModalIdx]?.uploadedVoiceNotes || []).map((v) => (
                  <View key={v.url} style={{ flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, marginTop: Spacing.sm }}>
                    <View style={{ flex: 1 }}>
                      <AttachmentVoiceRow attachment={{ file_url: v.url, duration_seconds: v.duration_seconds }} />
                    </View>
                    <TouchableOpacity
                      onPress={() => updateItem(itemVoiceModalIdx, 'uploadedVoiceNotes', (items[itemVoiceModalIdx].uploadedVoiceNotes || []).filter((x) => x.url !== v.url))}
                      accessibilityLabel="Remove this voice note"
                      hitSlop={12}
                    >
                      <Ionicons name="trash-outline" size={22} color={Colors.error} />
                    </TouchableOpacity>
                  </View>
                ))}
                {(items[itemVoiceModalIdx]?.pendingAttachments || []).length > 0 && (
                  <TouchableOpacity onPress={() => clearItemVoiceNotes(itemVoiceModalIdx)} style={{ alignSelf: 'center', marginTop: Spacing.sm }}>
                    <Text style={{ color: Colors.error, fontWeight: '600' }}>Clear recorded note(s) for this item</Text>
                  </TouchableOpacity>
                )}
              </>
            )}
          </View>
        </View>
      </Modal>

      <DateTimePickerModal
        visible={showDatePicker}
        mode="date"
        value={datePickerDate}
        minimumDate={getShopNow(timezone)}
        onConfirm={handleDateConfirm}
        onCancel={() => setShowDatePicker(false)}
      />
      <DateTimePickerModal
        visible={showTimePicker}
        mode="time"
        date={datePickerDate}
        onConfirm={handleTimeConfirm}
        onCancel={() => setShowTimePicker(false)}
      />
      <CollectDuesSheet
        visible={showDuesSheet}
        customer={customerId && customerHistory ? { id: customerId, name: customerName || customerHistory.name, credit_balance: customerHistory.credit_balance } : null}
        locationId={selectedLocation}
        onClose={() => setShowDuesSheet(false)}
        onDone={({ newBalance }) => {
          setShowDuesSheet(false);
          setDuesCollect(EMPTY_DUES);
          setCustomerHistory((h) => (h ? { ...h, credit_balance: newBalance } : h));
        }}
        onAddToOrder={items.length > 0 ? ({ amount, method }) => {
          setShowDuesSheet(false);
          setDuesCollect({ enabled: true, amount: String(amount), method, customerId });
        } : undefined}
        initial={duesCollect.enabled ? duesCollect : undefined}
      />
      <OpenRegisterSheet
        visible={showOpenRegister}
        locationId={selectedLocation}
        actionLabel="place order"
        onClose={() => setShowOpenRegister(false)}
        onOpened={() => {
          setShowOpenRegister(false);
          guardSubmit(handlePlaceOrder)();
        }}
        onSaveDraft={async () => {
          setShowOpenRegister(false);
          const saved = await handleSaveDraft();
          if (saved) showAlert('Saved as a draft', 'Open the register when you are ready, then tap this order at the top of Quick Checkout to finish it.');
        }}
      />
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  modeBar: {
    flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: Spacing.sm,
    width: '100%', maxWidth: 800, alignSelf: 'center', paddingHorizontal: Spacing.md, paddingTop: Spacing.sm, paddingBottom: Spacing.sm,
  },
  headerExpenseBtn: {
    flexDirection: 'row', alignItems: 'center', gap: 6,
    minHeight: 44, paddingHorizontal: Spacing.md, marginRight: Spacing.sm,
    borderRadius: BorderRadius.full, borderWidth: 1.5, borderColor: Colors.primary,
    backgroundColor: Colors.surface,
  },
  headerExpenseText: { color: Colors.primary, fontWeight: '700', fontSize: FontSize.md },
  modeSwitch: {
    flexDirection: 'row', flex: 1, minWidth: 240, backgroundColor: Colors.surfaceAlt,
    borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, padding: 4, gap: 4,
  },
  modeBtn: { flex: 1, minHeight: 48, borderRadius: BorderRadius.sm, alignItems: 'center', justifyContent: 'center' },
  modeBtnOn: { backgroundColor: Colors.primary },
  modeText: { fontSize: FontSize.md, fontWeight: '700', color: Colors.textSecondary },
  modeTextOn: { color: Colors.white },
  modeHelp: { flexDirection: 'row', alignItems: 'center', gap: 4, minHeight: 48, paddingHorizontal: Spacing.xs },
  modeHelpText: { fontSize: FontSize.md, color: Colors.primary, fontWeight: '700' },
  modeBlockText: { width: '100%', fontSize: FontSize.md, color: Colors.error, fontWeight: '700' },
  content: { padding: Spacing.md, paddingBottom: 100 },

  section: {
    backgroundColor: Colors.surface, borderRadius: BorderRadius.lg,
    padding: Spacing.md, marginBottom: Spacing.md,
    shadowColor: '#000', shadowOffset: { width: 0, height: 2 }, shadowOpacity: 0.06, shadowRadius: 6, elevation: 3,
  },
  sectionHeader: {
    flexDirection: 'row', alignItems: 'center', marginBottom: Spacing.md,
  },
  sectionIcon: {
    width: 36, height: 36, borderRadius: 18,
    backgroundColor: Colors.primary + '15', justifyContent: 'center', alignItems: 'center',
    marginRight: Spacing.sm,
  },
  sectionTitle: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text, flex: 1 },
  closeBtn: { padding: 4, borderRadius: 20, backgroundColor: Colors.background },

  label: { fontSize: FontSize.xs, fontWeight: '600', color: Colors.textSecondary, marginBottom: 4, marginTop: Spacing.xs },
  attachmentNote: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: 4 },
  input: {
    backgroundColor: Colors.background, borderWidth: 1, borderColor: Colors.border,
    borderRadius: BorderRadius.md, paddingHorizontal: Spacing.sm,
    paddingVertical: Spacing.sm, fontSize: FontSize.md, color: Colors.text,
    minHeight: 44,
  },
  fieldRow: { flexDirection: 'row', gap: Spacing.sm, flexWrap: 'wrap', zIndex: 10 },
  fieldHalf: { flex: 1, minWidth: 150 },

  orderTypeRow: { flexDirection: 'row', gap: Spacing.sm, flexWrap: 'wrap' },
  orderTypeBtn: {
    flex: 1, minWidth: 72, alignItems: 'center', justifyContent: 'center', gap: 4,
    paddingVertical: Spacing.xs, borderRadius: BorderRadius.lg,
    backgroundColor: Colors.background, borderWidth: 2, borderColor: Colors.border,
    minHeight: 56,
  },
  orderTypeBtnCompact: {
    flexBasis: '48%',
    maxWidth: '48%',
    minWidth: 0,
  },

  orderTypeBtnText: { fontSize: FontSize.sm, fontWeight: '700', color: Colors.textSecondary },
  orderTypeBtnTextCompact: { fontSize: FontSize.xs },

  chip: {
    paddingHorizontal: Spacing.md, paddingVertical: Spacing.sm, borderRadius: BorderRadius.full,
    backgroundColor: Colors.background, borderWidth: 1, borderColor: Colors.border,
  },
  chipActive: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  channelChip: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44 },
  chipText: { fontSize: FontSize.sm, color: Colors.textSecondary, fontWeight: '500' },
  chipTextActive: { color: Colors.white },

  checkRow: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    backgroundColor: Colors.background, borderWidth: 1, borderColor: Colors.border,
    borderRadius: BorderRadius.md, paddingHorizontal: Spacing.sm, paddingVertical: Spacing.sm,
    marginTop: Spacing.xs,
  },
  checkLabel: { fontSize: FontSize.sm, color: Colors.text, fontWeight: '600' },

  addItemBtn: {
    flexDirection: 'row', alignItems: 'center', gap: 4, minHeight: 44,
    backgroundColor: Colors.primary, paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm, borderRadius: BorderRadius.md,
  },
  fromGalleryBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, minHeight: 44,
    marginBottom: Spacing.sm, borderWidth: 1, borderColor: Colors.primary, borderRadius: BorderRadius.md,
  },
  fromGalleryText: { color: Colors.primary, fontWeight: '700', fontSize: FontSize.sm },
  addItemBtnText: { color: Colors.white, fontWeight: '700', fontSize: FontSize.sm },
  scanBtn: {
    flexDirection: 'row', alignItems: 'center', gap: 4, minHeight: 44,
    backgroundColor: Colors.surface, borderWidth: 2, borderColor: Colors.primary,
    paddingHorizontal: Spacing.md, borderRadius: BorderRadius.md, marginRight: Spacing.sm,
  },
  quickTagLink: { flexDirection: 'row', alignItems: 'center', gap: Spacing.xs, minHeight: 48, marginTop: Spacing.sm, paddingHorizontal: Spacing.sm },
  quickTagLinkText: { color: Colors.primary, fontSize: FontSize.md, fontWeight: '600', textDecorationLine: 'underline' },
  scanBtnText: { color: Colors.primary, fontWeight: '700', fontSize: FontSize.sm },

  emptyItems: { alignItems: 'center', paddingVertical: Spacing.xl },
  emptyText: { color: Colors.textLight, marginTop: Spacing.sm, fontSize: FontSize.sm, textAlign: 'center', padding: Spacing.md },

  itemCard: {
    backgroundColor: Colors.background, borderRadius: BorderRadius.md,
    padding: Spacing.md, marginBottom: Spacing.sm,
    borderWidth: 1, borderColor: Colors.border,
  },
  itemCardHeader: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    marginBottom: Spacing.sm,
  },
  itemNum: { fontSize: FontSize.md, fontWeight: '700', color: Colors.primary },

  pickProductBtn: {
    flexDirection: 'row', alignItems: 'center', gap: 4,
    backgroundColor: Colors.primary + '15', paddingHorizontal: Spacing.md,
    borderRadius: BorderRadius.md, alignSelf: 'flex-end',
    minHeight: 44, marginTop: 24,
  },
  pickProductText: { fontSize: FontSize.sm, color: Colors.primary, fontWeight: '600' },
  itemVoiceBadge: {
    position: 'absolute', top: -4, right: -4, backgroundColor: Colors.primary,
    borderRadius: 10, minWidth: 18, height: 18, justifyContent: 'center',
    alignItems: 'center', paddingHorizontal: 3,
  },
  itemVoiceBadgeText: { fontSize: 10, fontWeight: '700', color: Colors.white },

  baseProductTag: {
    flexDirection: 'row', alignItems: 'center', gap: 6,
    backgroundColor: Colors.successLight || '#E8F5E9', paddingHorizontal: Spacing.sm,
    paddingVertical: 6, borderRadius: BorderRadius.sm, marginTop: Spacing.xs, marginBottom: Spacing.xs,
  },
  baseProductTagText: { fontSize: FontSize.xs, color: Colors.success, fontWeight: '600' },
  taxHint: { marginTop: Spacing.xs, fontSize: FontSize.xs, color: Colors.textLight, fontStyle: 'italic' },

  qtyRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.xs },
  qtyBtn: {
    width: 44, height: 44, borderRadius: BorderRadius.md,
    backgroundColor: Colors.primary + '15', justifyContent: 'center', alignItems: 'center',
  },

  materialsSection: {
    marginTop: Spacing.sm, paddingTop: Spacing.sm,
    borderTopWidth: 1, borderTopColor: Colors.border,
  },
  materialRow: {
    flexDirection: 'row', gap: Spacing.xs, alignItems: 'center', marginBottom: Spacing.xs,
  },

  itemTotal: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-end',
    marginTop: Spacing.sm, paddingTop: Spacing.sm,
    borderTopWidth: 1, borderTopColor: Colors.border,
  },
  itemTotalLabel: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  itemTaxMeta: { fontSize: FontSize.xs, color: Colors.textLight, marginTop: 2 },
  itemTotalValue: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.success },

  grandTotalRow: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    marginBottom: Spacing.md,
  },
  grandTotalLabel: { fontSize: FontSize.xl, fontWeight: '700', color: Colors.text },
  grandTotalValue: { fontSize: FontSize.xxl, fontWeight: '700', color: Colors.primary },

  divider: { height: 1, backgroundColor: Colors.border, marginVertical: Spacing.md },

  discToggle: {
    width: 44, height: 44, borderRadius: BorderRadius.md,
    borderWidth: 1, borderColor: Colors.border,
    justifyContent: 'center', alignItems: 'center',
  },

  payMethodBtn: {
    flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6,
    paddingVertical: Spacing.sm, borderRadius: BorderRadius.md,
    backgroundColor: Colors.background, borderWidth: 1, borderColor: Colors.border,
    minHeight: 44,
  },
  payMethodBtnActive: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  payMethodText: { fontSize: 12, fontWeight: '700', color: Colors.textSecondary },
  payMethodTextActive: { color: Colors.white },

  grandTotalBox: { marginTop: Spacing.md, gap: 4 },
  summaryLine: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  summaryLabel: { fontSize: FontSize.sm, color: Colors.textSecondary },
  summaryValue: { fontSize: FontSize.sm, color: Colors.text, fontWeight: '600' },

  customerHint: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    backgroundColor: Colors.primary + '10', padding: 10, borderRadius: BorderRadius.md, marginTop: Spacing.sm,
  },
  customerHintText: { fontSize: 12, color: Colors.text, flex: 1 },
  customerHintRegistered: { backgroundColor: Colors.successLight, borderWidth: 1, borderColor: Colors.success },
  customerHintTextRegistered: { fontWeight: '600' },

  draftActionsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: Spacing.sm,
    marginTop: Spacing.lg,
  },
  draftActionBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    borderWidth: 1,
    borderColor: Colors.primary + '55',
    backgroundColor: Colors.primary + '10',
    borderRadius: BorderRadius.md,
    paddingVertical: Spacing.sm,
    paddingHorizontal: Spacing.xs,
  },
  draftActionText: { fontSize: FontSize.sm, color: Colors.primary, fontWeight: '700' },
  
  draftChipTop: {
    flexDirection: 'row', alignItems: 'center',
    backgroundColor: Colors.surface,
    borderWidth: 1, borderColor: Colors.border,
    paddingHorizontal: 12, paddingVertical: 8,
    borderRadius: 20,
  },
  draftChipTopActive: {
    backgroundColor: Colors.primary,
    borderWidth: 1, borderColor: Colors.primary,
  },
  draftChipTopText: {
    color: Colors.textSecondary, fontSize: FontSize.sm, fontWeight: '600'
  },
  draftChipTopTextActive: {
    color: '#fff', fontSize: FontSize.sm, fontWeight: '700'
  },
  newSaleBtnTop: {
    flexDirection: 'row', alignItems: 'center',
    backgroundColor: Colors.background,
    borderWidth: 1, borderColor: Colors.border,
    paddingHorizontal: 12, paddingVertical: 8,
    borderRadius: 20, marginLeft: 8
  },
  newSaleBtnTopText: {
    color: Colors.primary, fontSize: FontSize.sm, fontWeight: '600'
  },

  submitErrorsBox: {
    marginTop: Spacing.md,
    borderWidth: 1,
    borderColor: Colors.error + '55',
    backgroundColor: Colors.error + '12',
    borderRadius: BorderRadius.md,
    padding: Spacing.sm,
    gap: 4,
  },
  submitErrorsTitle: {
    fontSize: FontSize.sm,
    fontWeight: '700',
    color: Colors.error,
  },
  submitErrorItem: {
    fontSize: FontSize.xs,
    color: Colors.text,
    lineHeight: 18,
  },

  addGstinLink: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
    minHeight: 48,
    marginTop: Spacing.sm,
  },
  addGstinText: {
    fontSize: FontSize.md,
    color: Colors.primary,
    fontWeight: '600',
  },
  gstIncludedText: {
    fontSize: FontSize.sm,
    color: Colors.textSecondary,
    textAlign: 'right',
    marginTop: Spacing.xs,
  },
  billErrorText: {
    fontSize: FontSize.md,
    color: Colors.error,
    fontWeight: '600',
    marginTop: Spacing.sm,
  },
  placeOrderBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8,
    backgroundColor: Colors.success, paddingVertical: Spacing.md,
    borderRadius: BorderRadius.lg, marginTop: Spacing.lg,
    shadowColor: Colors.success, shadowOffset: { width: 0, height: 4 }, shadowOpacity: 0.3, shadowRadius: 8, elevation: 6,
  },
  placeOrderText: { color: Colors.white, fontWeight: '800', fontSize: FontSize.lg },

  // Modal
  modalOverlay: {
    flex: 1, backgroundColor: 'rgba(0,0,0,0.4)', justifyContent: 'flex-end',
  },
  modalCard: {
    backgroundColor: Colors.surface, borderTopLeftRadius: 20, borderTopRightRadius: 20,
    padding: Spacing.lg, maxHeight: '85%', minHeight: 500,
    width: '100%', maxWidth: 600,
  },
  modalHeader: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    marginBottom: Spacing.md,
  },
  modalTitle: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text },
  draftLoader: { paddingVertical: Spacing.lg, alignItems: 'center' },
  draftItemCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
    paddingVertical: Spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: Colors.border,
  },
  draftItemTitle: { fontSize: FontSize.md, color: Colors.text, fontWeight: '700' },
  draftItemMeta: { fontSize: FontSize.xs, color: Colors.textSecondary, marginTop: 2 },
  searchRow: {
    flexDirection: 'row', alignItems: 'center', gap: Spacing.sm,
    backgroundColor: Colors.background, borderRadius: BorderRadius.md,
    paddingHorizontal: Spacing.sm, marginBottom: Spacing.md,
    borderWidth: 1, borderColor: Colors.border,
  },
  searchInput: { flex: 1, fontSize: FontSize.md, color: Colors.text, minHeight: 44 },

  productPickItem: {
    flexDirection: 'row', alignItems: 'center', gap: Spacing.md,
    paddingVertical: Spacing.sm, borderBottomWidth: 1, borderBottomColor: Colors.border,
  },
  productPickIcon: {
    width: 44, height: 44, borderRadius: 10,
    backgroundColor: Colors.primary + '12', justifyContent: 'center', alignItems: 'center',
  },
  productPickName: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  productPickPrice: { fontSize: FontSize.sm, color: Colors.success, fontWeight: '600' },

  // Material Picker specific
  materialPickCard: {
    flexDirection: 'row', alignItems: 'center', gap: Spacing.md,
    backgroundColor: Colors.background, borderRadius: BorderRadius.md,
    padding: Spacing.sm, borderWidth: 1, borderColor: Colors.border,
  },
  materialIconBox: {
    width: 38, height: 38, borderRadius: 19,
    backgroundColor: Colors.primary + '10', justifyContent: 'center', alignItems: 'center',
  },
  materialPickName: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  materialPickCategory: { fontSize: FontSize.xs, color: Colors.textSecondary, marginTop: 1 },
  addCircle: {
    width: 28, height: 28, borderRadius: 14,
    backgroundColor: Colors.primary + '10', justifyContent: 'center', alignItems: 'center',
  },

  // Suggestions
  suggestionsBox: {
    position: 'absolute', top: 72, left: 0, right: 0,
    backgroundColor: Colors.surface, borderRadius: BorderRadius.md,
    borderWidth: 1, borderColor: Colors.border,
    zIndex: 1000, elevation: 10,
    shadowColor: '#000', shadowOffset: { width: 0, height: 4 }, shadowOpacity: 0.1, shadowRadius: 8,
    overflow: 'hidden',
    maxHeight: 200,
  },
  suggestionItem: {
    flexDirection: 'row', alignItems: 'center', padding: 12,
    borderBottomWidth: 1, borderBottomColor: Colors.border,
  },
  suggestionName: { fontSize: FontSize.sm, fontWeight: '700', color: Colors.text },
  suggestionPhone: { fontSize: 12, color: Colors.textSecondary },
});
