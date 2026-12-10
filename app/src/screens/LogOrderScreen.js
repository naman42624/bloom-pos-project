import React, { useState, useEffect, useCallback, useRef } from 'react';
import { View, Text, StyleSheet, ScrollView, TextInput, TouchableOpacity, ActivityIndicator, Alert, Platform, Modal } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as ImagePicker from 'expo-image-picker';
import api from '../services/api';
import { computeBill } from '../utils/gst';
import useBillSettings from '../hooks/useBillSettings';
import VoiceNoteRecorder from '../components/VoiceNoteRecorder';
import SoldByPicker from '../components/SoldByPicker';
import RoutePicker from '../components/RoutePicker';
import SavedAddressChips from '../components/SavedAddressChips';
import OccasionPicker from '../components/OccasionPicker';
import SavedAsNote from '../components/SavedAsNote';
import DateTimePickerModal from '../components/DateTimePickerModal';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';
import { useAuth } from '../context/AuthContext';
import { getShopNow } from '../utils/datetime';
import { bumpActivity } from '../hooks/useIdleLock';
import useSubmitGuard from '../hooks/useSubmitGuard';
import OldDuesCard, { EMPTY_DUES, duesAmountError, takeNowSummary } from '../components/OldDuesCard';
import CollectDuesSheet from '../components/CollectDuesSheet';
import OpenRegisterSheet from '../components/OpenRegisterSheet';
import { occasionPayload, occasionProblem } from '../utils/occasions';
import { appAlert } from '../utils/alert';
import { balanceChoiceDefault } from '../utils/pasteOrder';

const CHANNELS = [
  { key: 'whatsapp', label: 'WhatsApp', icon: 'logo-whatsapp' },
  { key: 'email', label: 'Email', icon: 'mail' },
  { key: 'website', label: 'Website', icon: 'globe' },
  { key: 'phone', label: 'Phone', icon: 'call' },
];
const LAST_CHANNEL_KEY = 'lastLogOrderChannel';

const PAYMENT_METHODS = [
  { key: 'cash', label: 'Cash', icon: 'cash-outline' },
  { key: 'card', label: 'Card', icon: 'card-outline' },
  { key: 'upi', label: 'UPI', icon: 'phone-portrait-outline' },
];

// One-button alert with an optional handler once it is dismissed (utils/alert.js
// shows the app's own dialog on web).
function showAlert(title, message, onDismiss) {
  appAlert(title, message, onDismiss ? [{ text: 'OK', onPress: onDismiss }] : undefined);
}

export default function LogOrderScreen({ navigation, route }) {
  const { user, activeLocation, settings } = useAuth();
  const billSettings = useBillSettings();
  const timezone = settings?.timezone?.value || 'Asia/Kolkata';

  const [channel, setChannel] = useState('whatsapp');

  // Customer — phone/name with debounced search-as-you-type, matching QuickCheckoutScreen.
  const [customerPhone, setCustomerPhone] = useState('');
  const [customerName, setCustomerName] = useState('');
  const [customerId, setCustomerId] = useState(null);
  // The name saved for the picked customer, so a different typed name can say "Saved as ..."
  const [matchedCustomerName, setMatchedCustomerName] = useState('');
  // Optional: what the order is for. No default, nothing remembered between orders.
  const [occasion, setOccasion] = useState({ occasion: null, occasion_label: '', occasion_yearly: false });
  const [customerSuggestions, setCustomerSuggestions] = useState([]);
  const [showCustomerSuggestions, setShowCustomerSuggestions] = useState(false);
  const [customerDues, setCustomerDues] = useState(0);
  const [showDuesSheet, setShowDuesSheet] = useState(false);
  const [showOpenRegister, setShowOpenRegister] = useState(false);
  const [duesCollect, setDuesCollect] = useState(EMPTY_DUES);
  const [customerSearchTarget, setCustomerSearchTarget] = useState('phone');
  const customerSearchTimer = useRef(null);

  const [note, setNote] = useState('');
  const [items, setItems] = useState([]);
  const [customItemName, setCustomItemName] = useState('');
  const [customItemPrice, setCustomItemPrice] = useState('');

  // Product catalog search-as-you-type — a fast path alongside the free-text custom item fallback.
  const [productSearch, setProductSearch] = useState('');
  const [productSuggestions, setProductSuggestions] = useState([]);
  const [showProductSuggestions, setShowProductSuggestions] = useState(false);
  const productSearchTimer = useRef(null);

  // Payment — defaults to "not paid yet", the common case for a WhatsApp/phone order.
  const [paymentMode, setPaymentMode] = useState('unpaid'); // 'unpaid' | 'paid_full' | 'partial'
  const [paymentMethod, setPaymentMethod] = useState('cash');
  const [paymentAmount, setPaymentAmount] = useState('');

  const [fulfilment, setFulfilment] = useState('pickup');
  const [receiverName, setReceiverName] = useState('');
  const [receiverPhone, setReceiverPhone] = useState('');
  const [deliveryAddress, setDeliveryAddress] = useState('');
  const [routeId, setRouteId] = useState(null);

  // Scheduled date/time for advance orders — both optional.
  const [scheduledDate, setScheduledDate] = useState('');
  const [scheduledTime, setScheduledTime] = useState('');
  const [datePickerDate, setDatePickerDate] = useState(getShopNow(timezone));
  const [showDatePicker, setShowDatePicker] = useState(false);
  const [showTimePicker, setShowTimePicker] = useState(false);

  const [priority, setPriority] = useState('normal');

  // Skip-assignment — user-controlled, defaults OFF. An earlier version of this screen
  // hardcoded skip_assignment: true unconditionally, which force-marked every logged
  // order "ready" with production tasks pre-completed before any florist saw them.
  // This must stay an explicit, visible, opt-in staff choice.
  const [skipAssignment, setSkipAssignment] = useState(false);

  const [pendingAttachments, setPendingAttachments] = useState([]);
  // Which item (by index in `items`) currently has the voice-note recording
  // modal open, or null. Per-item photo/voice note — each item can optionally
  // carry its own reference photo/voice note, distinct from the order-level
  // ones above (e.g. "this specific rose needs to be this exact shade").
  const [itemVoiceModalIdx, setItemVoiceModalIdx] = useState(null);
  const [saving, setSaving] = useState(false);
  const guardSubmit = useSubmitGuard();
  const [soldBy, setSoldBy] = useState(null);

  const [vendorName, setVendorName] = useState('');
  const isOwner = user?.role === 'owner';
  // Vendor picker (owner only): the vendors list, the picked one and their order no.
  const [vendors, setVendors] = useState([]);
  const [vendorId, setVendorId] = useState(null);
  const [vendorSearch, setVendorSearch] = useState('');
  const [vendorOrderRef, setVendorOrderRef] = useState('');
  const [newVendorOpen, setNewVendorOpen] = useState(false);
  const [newVendorName, setNewVendorName] = useState('');
  const [addingVendor, setAddingVendor] = useState(false);

  // "Rest of the payment": 'today' (typed orders: no chip picked, nothing extra
  // sent) | 'open' (Counter or owner) | 'cod' (Rider collects) | 'dues'.
  const [balanceChoice, setBalanceChoice] = useState('today');
  const [fromPaste, setFromPaste] = useState(false);
  const [pastedCodAmount, setPastedCodAmount] = useState(null);
  // Advance the owner already received (owner only). Empty = nothing sent.
  const [advanceAmount, setAdvanceAmount] = useState('');
  const [advanceMethod, setAdvanceMethod] = useState('upi');
  const [advanceOpen, setAdvanceOpen] = useState(false);
  const [addingCustomer, setAddingCustomer] = useState(false);
  const scrollRef = useRef(null);
  const customerSectionY = useRef(0);

  const [sourceOrderRequestId, setSourceOrderRequestId] = useState(null);
  const prefillAppliedTokenRef = useRef(null);
  // The photo the last paste added, so a second paste replaces it (photos added by hand stay).
  const pastePhotoUriRef = useRef(null);
  const channelFromRequestRef = useRef(false);

  useEffect(() => {
    const prefillToken = route.params?.prefillToken;
    const req = route.params?.prefillRequest;
    if (!prefillToken || !req || prefillAppliedTokenRef.current === prefillToken) return;
    prefillAppliedTokenRef.current = prefillToken;

    // The customer sent this through the shop's order link, so tag it Website.
    // Not saved as the remembered channel, and the remembered one must not
    // overwrite it when it loads late.
    channelFromRequestRef.current = true;
    setChannel('website');
    setSourceOrderRequestId(req.id);
    setFulfilment(req.order_type === 'delivery' ? 'delivery' : 'pickup');
    setReceiverName(req.recipient_name || '');
    setReceiverPhone(req.recipient_phone || '');
    setDeliveryAddress(req.delivery_address || '');
    if (req.message) setNote(`Card message: ${req.message}`);
    if (req.requested_date) setScheduledDate(req.requested_date);
    if (req.requested_time) {
      // requested_time is deliberately free text on the customer-facing
      // page ("morning", "6 PM" — see spec §3, "this is a request, not a
      // committed slot"), but scheduledTime here is normally only ever a
      // strict HH:MM value from the time picker (line ~350) that flows
      // into sales.scheduled_time — a TIME column in production's
      // schema-of-record (server/config/schema.sql), even though this
      // dev DB has silently drifted to text with no codified migration.
      // A non-time string here would fail the cast in production. Only
      // accept it as scheduledTime if it actually looks like a time;
      // otherwise fold it into the note like the card message above.
      if (/^\d{1,2}:\d{2}/.test(req.requested_time.trim())) {
        setScheduledTime(req.requested_time.trim());
      } else {
        setNote((prev) => (prev ? `${prev}\nRequested time: ${req.requested_time}` : `Requested time: ${req.requested_time}`));
      }
    }
    if (req.customer_id) {
      setCustomerId(req.customer_id);
      setMatchedCustomerName(req.customer_name || '');
      setCustomerName(req.customer_name || '');
      setCustomerPhone(req.customer_phone || '');
    }

    (async () => {
      const resolvedItems = [];
      for (const item of (req.items_json || [])) {
        if (item.custom) {
          resolvedItems.push({
            product_id: null,
            product_name: item.description,
            quantity: item.quantity || 1,
            unit_price: 0,
          });
          continue;
        }
        try {
          const res = await api.getProduct(item.product_id);
          const product = res.data;
          if (!product || product.is_active === false || product.is_active === 0) {
            throw new Error('inactive');
          }
          resolvedItems.push({
            product_id: product.id,
            product_name: product.name,
            quantity: item.quantity || 1,
            unit_price: Number(product.selling_price) || 0,
          });
        } catch {
          resolvedItems.push({
            product_id: null,
            product_name: `Item no longer available (was product #${item.product_id}) — confirm with customer`,
            quantity: item.quantity || 1,
            unit_price: 0,
          });
        }
      }
      setItems(resolvedItems);
    })();

    navigation.setParams({ prefillRequest: undefined, prefillToken: undefined });
  }, [route.params?.prefillToken]);

  // Pre-fill from a pasted WhatsApp message (PasteOrderScreen -> pasteToForm).
  useEffect(() => {
    const prefillToken = route.params?.prefillToken;
    const p = route.params?.prefillPaste;
    if (!prefillToken || !p || prefillAppliedTokenRef.current === prefillToken) return;
    prefillAppliedTokenRef.current = prefillToken;

    // WhatsApp, not saved as the remembered channel (same trick as above).
    channelFromRequestRef.current = true;
    setChannel('whatsapp');
    // A paste is a new order: never tie it to an order request opened earlier.
    setSourceOrderRequestId(null);
    const ful = p.fulfilment === 'delivery' ? 'delivery' : 'pickup';
    setFulfilment(ful);
    setReceiverName(p.receiverName || '');
    setReceiverPhone(p.receiverPhone || '');
    setDeliveryAddress(p.deliveryAddress || '');
    if (p.scheduledDate) setScheduledDate(p.scheduledDate);
    const noteLines = p.note ? [p.note] : [];
    if (p.scheduledTime) {
      // Only a real HH:MM time goes to scheduled_time; anything else goes to the note.
      const t = String(p.scheduledTime).trim();
      if (/^\d{1,2}:\d{2}$/.test(t)) setScheduledTime(t);
      else noteLines.push(`Time: ${t}`);
    }
    setPriority(p.priority === 'rush' ? 'rush' : 'normal');
    setItems((p.items || []).map((it) => ({
      product_id: it.product_id ?? null,
      product_name: it.product_name,
      quantity: it.quantity || 1,
      unit_price: Number(it.unit_price) || 0,
    })));

    setFromPaste(true);
    setBalanceChoice(balanceChoiceDefault({ pasted: p.balancePlan || 'open', fulfilment: ful }));
    setPastedCodAmount(p.balancePlan === 'cod' && p.codAmount != null ? Number(p.codAmount) : null);

    const adv = p.ownerAdvance && Number(p.ownerAdvance.amount) > 0 ? p.ownerAdvance : null;
    if (adv && isOwner) {
      setAdvanceAmount(String(adv.amount));
      setAdvanceMethod(adv.method === 'cash' ? 'cash' : 'upi');
    } else {
      setAdvanceAmount('');
      // Only the owner can record money they took; everyone else leaves a note.
      if (adv) noteLines.push(`Advance ₹${adv.amount} — taken by owner?`);
    }
    setNote(noteLines.join('\n'));

    if (isOwner && p.vendorId) {
      setVendorId(p.vendorId);
      setVendorName('');
    }
    if (isOwner && p.vendorRef) setVendorOrderRef(String(p.vendorRef));

    // A name from the message goes in the search box; nobody is picked for them.
    // With no name in the message, a customer picked before the paste is cleared too.
    setCustomerId(null);
    setMatchedCustomerName('');
    setCustomerPhone('');
    if (p.customerHint) handleNameChange(String(p.customerHint));
    else setCustomerName('');

    // Replace the earlier paste photo, keep any photo or voice note added by hand.
    const oldPastePhoto = pastePhotoUriRef.current;
    pastePhotoUriRef.current = p.photoUri || null;
    setPendingAttachments((prev) => {
      const kept = oldPastePhoto ? prev.filter((a) => a.uri !== oldPastePhoto) : prev;
      return p.photoUri ? [...kept, { uri: p.photoUri, type: 'photo', durationSeconds: null }] : kept;
    });

    navigation.setParams({ prefillPaste: undefined, prefillToken: undefined });
  }, [route.params?.prefillToken]);

  // Vendors list for the owner's vendor picker.
  useEffect(() => {
    if (!isOwner) return undefined;
    let cancelled = false;
    api.getVendors().then((res) => {
      if (!cancelled) setVendors((res.data || []).filter((v) => v.is_active !== false && v.is_active !== 0));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [isOwner]);

  // A vendor picked by id (from a paste) gets its name once the list is in.
  useEffect(() => {
    if (!vendorId || vendorName) return;
    const v = vendors.find((x) => Number(x.id) === Number(vendorId));
    if (v) setVendorName(v.name);
  }, [vendorId, vendors]);

  useEffect(() => {
    // Remember last-used channel per staff member, per staff-ux-checklist §4
    try {
      const AsyncStorage = require('@react-native-async-storage/async-storage').default;
      AsyncStorage.getItem(LAST_CHANNEL_KEY).then((v) => { if (v && !channelFromRequestRef.current) setChannel(v); });
    } catch { /* ignore */ }
  }, []);

  // Previous dues for the chosen customer: the same lookup Quick Checkout uses
  // when a customer is picked, so both screens show the same figure.
  useEffect(() => {
    setDuesCollect(EMPTY_DUES);
    setCustomerDues(0);
    if (!customerId || !customerPhone || customerPhone.length < 10) return undefined;
    let cancelled = false;
    api.customerLookupEnhanced(customerPhone).then((res) => {
      if (!cancelled && res.data) setCustomerDues(Number(res.data.credit_balance) || 0);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [customerId]);

  const selectChannel = (key) => {
    setChannel(key);
    try {
      const AsyncStorage = require('@react-native-async-storage/async-storage').default;
      AsyncStorage.setItem(LAST_CHANNEL_KEY, key);
    } catch { /* ignore */ }
  };

  // ── Customer search-as-you-type (mirrors QuickCheckoutScreen's handlePhoneChange/
  // handleNameChange/selectCustomer, without the sender/receiver duplication this
  // screen doesn't need — just the single buyer phone+name pair). ──
  const handlePhoneChange = useCallback((rawText) => {
    const text = rawText.replace(/[^0-9+\-\s()]/g, '');
    setCustomerPhone(text);
    setCustomerId(null);
    setMatchedCustomerName('');
    setShowCustomerSuggestions(false);
    if (customerSearchTimer.current) clearTimeout(customerSearchTimer.current);
    if (text.length >= 3) {
      customerSearchTimer.current = setTimeout(async () => {
        try {
          const res = await api.customerSearch(text);
          if (res.data && res.data.length > 0) {
            setCustomerSearchTarget('phone');
            setCustomerSuggestions(res.data);
            setShowCustomerSuggestions(true);
          } else {
            setCustomerSuggestions([]);
            setShowCustomerSuggestions(false);
          }
        } catch { /* ignore — not found is a normal quick-add path */ }
      }, 300);
    } else {
      setCustomerSuggestions([]);
    }
  }, []);

  const handleNameChange = useCallback((text) => {
    setCustomerName(text);
    setShowCustomerSuggestions(false);
    if (customerSearchTimer.current) clearTimeout(customerSearchTimer.current);
    if (text.length >= 3) {
      customerSearchTimer.current = setTimeout(async () => {
        try {
          const res = await api.customerSearch(text);
          if (res.data && res.data.length > 0) {
            setCustomerSearchTarget('name');
            setCustomerSuggestions(res.data);
            setShowCustomerSuggestions(true);
          } else {
            setCustomerSuggestions([]);
            setShowCustomerSuggestions(false);
          }
        } catch { /* ignore */ }
      }, 300);
    } else {
      setCustomerSuggestions([]);
    }
  }, []);

  const selectCustomer = useCallback((c) => {
    setCustomerPhone(c.phone || '');
    setCustomerName(c.name || '');
    setMatchedCustomerName(c.id ? (c.name || '') : '');
    setCustomerId(c.id || null); // customerSearch results carry a real id, unlike customerLookup
    setShowCustomerSuggestions(false);
    setCustomerSuggestions([]);
  }, []);

  // ── Product catalog search-as-you-type ──
  const handleProductSearchChange = useCallback((text) => {
    setProductSearch(text);
    if (productSearchTimer.current) clearTimeout(productSearchTimer.current);
    if (text.trim().length >= 2) {
      productSearchTimer.current = setTimeout(async () => {
        try {
          const res = await api.getProducts({ search: text.trim(), limit: 8 });
          const results = res.data || [];
          setProductSuggestions(results);
          setShowProductSuggestions(results.length > 0);
        } catch { /* ignore */ }
      }, 300);
    } else {
      setProductSuggestions([]);
      setShowProductSuggestions(false);
    }
  }, []);

  const selectProduct = (product) => {
    setItems((prev) => [...prev, {
      product_id: product.id,
      product_name: product.name,
      quantity: 1,
      unit_price: Number(product.selling_price) || 0,
    }]);
    setProductSearch('');
    setProductSuggestions([]);
    setShowProductSuggestions(false);
  };

  const pickReferencePhoto = async () => {
    const { status } = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (status !== 'granted') {
      showAlert('Permission Required', 'Please allow access to your photo library.');
      return;
    }
    const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], quality: 0.8, allowsEditing: true });
    if (result.canceled) return;
    setPendingAttachments((prev) => [...prev, { uri: result.assets[0].uri, type: 'photo', durationSeconds: null }]);
  };

  const addCustomItem = () => {
    if (!customItemName.trim()) return;
    setItems((prev) => [...prev, {
      product_id: null,
      product_name: customItemName.trim(),
      quantity: 1,
      unit_price: parseFloat(customItemPrice) || 0,
    }]);
    setCustomItemName('');
    setCustomItemPrice('');
  };

  const removeItem = (idx) => setItems((prev) => prev.filter((_, i) => i !== idx));

  const pickItemPhoto = async (idx) => {
    const { status } = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (status !== 'granted') {
      showAlert('Permission Required', 'Please allow access to your photo library.');
      return;
    }
    const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], quality: 0.8, allowsEditing: true });
    if (result.canceled) return;
    setItems((prev) => prev.map((it, i) => (i === idx
      ? { ...it, pendingAttachments: [...(it.pendingAttachments || []), { uri: result.assets[0].uri, type: 'photo', durationSeconds: null }] }
      : it)));
  };

  const addItemVoiceNote = (idx, uri, durationSeconds) => {
    setItems((prev) => prev.map((it, i) => (i === idx
      ? { ...it, pendingAttachments: [...(it.pendingAttachments || []), { uri, type: 'voice_note', durationSeconds }] }
      : it)));
    setItemVoiceModalIdx(null);
  };

  const clearItemAttachments = (idx) => setItems((prev) => prev.map((it, i) => (i === idx ? { ...it, pendingAttachments: [] } : it)));

  // The order's total exactly as the server saves it (utils/gst.js): prices
  // include GST, so only the owner's round-off can change the sum
  const computeItemsTotal = () => computeBill(
    items.map((it) => ({ unitPrice: Number(it.unit_price) || 0, qty: Number(it.quantity) || 0, taxRate: 0 })),
    null, null, { roundOff: !!billSettings.round_off }
  ).payable;

  const selectPaymentMode = (mode) => {
    setPaymentMode(mode);
    if (mode === 'paid_full') {
      setPaymentAmount(computeItemsTotal().toFixed(2));
    } else if (mode === 'unpaid') {
      setPaymentAmount('');
    }
    // 'partial' — leave whatever the staff member already typed alone.
  };

  // ── Scheduled date/time — same pattern as QuickCheckoutScreen's handleDateConfirm/handleTimeConfirm ──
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

  // Switching to pickup drops "Rider collects": a rider only collects on a delivery.
  const chooseFulfilment = (f) => {
    setFulfilment(f);
    if (f !== 'delivery' && balanceChoice === 'cod') {
      setBalanceChoice(balanceChoiceDefault({ pasted: fromPaste ? 'cod' : null, fulfilment: f }));
    }
  };

  // Tapping the picked chip again un-picks it (back to the usual behaviour).
  const chooseBalance = (key) => setBalanceChoice((prev) => (prev === key ? 'today' : key));

  const pickVendor = (v) => {
    setVendorId(v.id);
    setVendorName(v.name || '');
    setVendorSearch('');
    setNewVendorOpen(false);
  };

  const clearVendor = () => {
    setVendorId(null);
    setVendorName('');
  };

  const addNewVendor = async () => {
    const name = newVendorName.trim();
    if (!name || addingVendor) return;
    setAddingVendor(true);
    try {
      const res = await api.createVendor({ name });
      const v = res.data;
      if (v && v.id) {
        setVendors((prev) => [...prev, v].sort((a, b) => String(a.name).localeCompare(String(b.name))));
        pickVendor(v);
        setNewVendorName('');
      }
    } catch (err) {
      const msg = /already exists/i.test(err.message || '')
        ? 'A vendor with that name is already saved. Type the name in the vendor search and pick it.'
        : 'Could not add the vendor. Check the name and try again.';
      showAlert('Vendor not added', msg);
    } finally {
      setAddingVendor(false);
    }
  };

  // Customer's phone as 10 digits (a leading 91 dropped), for "Add new customer".
  const typedPhone10 = (() => {
    const d = customerPhone.replace(/\D/g, '');
    return d.length === 12 && d.startsWith('91') ? d.slice(2) : d;
  })();
  const canAddNewCustomer = !customerId && /^[6-9]\d{9}$/.test(typedPhone10) && customerName.trim().length > 0;

  const addNewCustomer = async () => {
    if (!canAddNewCustomer || addingCustomer) return;
    setAddingCustomer(true);
    try {
      const res = await api.createCustomer({ name: customerName.trim(), phone: typedPhone10 });
      if (res.data && res.data.id) selectCustomer(res.data);
    } catch (err) {
      const msg = /already exists/i.test(err.message || '')
        ? 'This phone number is already saved. Type it in the phone box above and pick the customer from the list.'
        : 'Could not add the customer. Check the phone number and name, then try again.';
      showAlert('Customer not added', msg);
    } finally {
      setAddingCustomer(false);
    }
  };

  // Matches QuickCheckoutScreen's checkRegisterStatus exactly.
  const checkRegisterStatus = async (locId) => {
    if (!locId) return false;
    try {
      const res = await api.getRegisterStatus(locId);
      return res.isOpen === true;
    } catch { return false; }
  };

  const canSave = !saving && (items.length > 0 || note.trim().length > 0);

  const handleSave = async () => {
    if (!canSave) return;

    const occasionIssue = occasionProblem(occasion);
    if (occasionIssue) {
      showAlert('One more thing', occasionIssue);
      return;
    }

    // A payment is being recorded — validate the amount, and if it's cash, the physical
    // register must be open before we let this write happen (only cash writes affect
    // expected_cash; card/UPI never need this check).
    if (paymentMode !== 'unpaid') {
      const amt = parseFloat(paymentAmount);
      if (!amt || amt <= 0) {
        showAlert('Enter payment amount', 'Please enter how much was paid, or switch back to "Not paid yet".');
        return;
      }
    }

    // "Rest of the payment" only applies while the order isn't paid in full.
    const restChoice = paymentMode !== 'paid_full' ? balanceChoice : 'today';
    if (restChoice === 'dues' && !customerId) {
      scrollRef.current?.scrollTo({ y: Math.max(0, customerSectionY.current - Spacing.md), animated: true });
      showAlert('Pick the customer', 'Pick the customer who owes this. Search by phone or name above.');
      return;
    }

    // Advance the owner already received: sent only when the owner typed an amount.
    let ownerAdvance = null;
    if (isOwner && advanceAmount.trim()) {
      const adv = Math.round((parseFloat(advanceAmount) || 0) * 100) / 100;
      if (adv <= 0) {
        showAlert('Check the advance', 'Type how much you received, or clear the advance box.');
        return;
      }
      ownerAdvance = { amount: adv, method: advanceMethod === 'cash' ? 'cash' : 'upi' };
    }

    // Old dues added to this order (from the Old dues panel) are taken in the
    // method chosen there, after the order is created.
    const collectingDues = !!(duesCollect.enabled && customerId && customerDues > 0);
    if (collectingDues) {
      const duesErr = duesAmountError(customerDues, duesCollect);
      if (duesErr) {
        showAlert('Check the dues amount', duesErr);
        return;
      }
    }
    const duesMethod = duesCollect.method === 'upi' ? 'upi' : 'cash';

    // Only cash touches the physical register, so only cash needs it open.
    const needsRegister = (paymentMode !== 'unpaid' && paymentMethod === 'cash') || (collectingDues && duesMethod === 'cash');
    if (needsRegister) {
      const isOpen = await checkRegisterStatus(activeLocation?.id);
      if (!isOpen) {
        // Open it right here instead of a trip to Cash Register.
        setShowOpenRegister(true);
        return;
      }
    }

    setSaving(true);

    // Step 1: create the sale. If this fails, nothing was created server-side —
    // it's safe to show a hard failure and let the staff member retry.
    let saleId;
    let savedItems = [];
    try {
      const payload = {
        location_id: activeLocation?.id,
        order_type: fulfilment,
        channel,
        priority,
        customer_id: customerId,
        customer_name: customerName || undefined,
        customer_phone: customerPhone || undefined,
        // Strip the local-only pendingAttachments field — the server doesn't need it
        // (per-item photos/voice notes upload separately, after creation, once each
        // item has a real sale_item_id — see Step 2 below).
        items: (items.length > 0 ? items : [{ product_id: null, product_name: 'See notes', quantity: 1, unit_price: 0 }])
          .map(({ pendingAttachments, ...rest }) => rest),
        notes: note || undefined,
        receiver_name: fulfilment === 'delivery' ? receiverName : undefined,
        receiver_phone: fulfilment === 'delivery' ? receiverPhone : undefined,
        delivery_address: fulfilment === 'delivery' ? deliveryAddress : undefined,
        route_id: fulfilment === 'delivery' ? routeId : undefined,
        scheduled_date: scheduledDate || undefined,
        scheduled_time: scheduledTime || undefined,
        ...(paymentMode !== 'unpaid' ? { payments: [{ method: paymentMethod, amount: parseFloat(paymentAmount) || 0 }] } : {}),
        ...(skipAssignment ? { skip_assignment: true } : {}),
        ...(user?.role === 'owner' || user?.role === 'manager' ? { vendor_name: vendorName || null } : {}),
        ...(isOwner && vendorId ? { vendor_id: vendorId } : {}),
        ...(isOwner && vendorOrderRef.trim() ? { vendor_order_ref: vendorOrderRef.trim() } : {}),
        ...(restChoice === 'open' ? { balance_open: true } : {}),
        ...(restChoice === 'dues' ? { is_credit_sale: true } : {}),
        ...(ownerAdvance ? { owner_advance: ownerAdvance } : {}),
        ...(sourceOrderRequestId ? { source_order_request_id: sourceOrderRequestId } : {}),
        ...(soldBy != null ? { sold_by: soldBy } : {}),
        ...occasionPayload(occasion),
      };
      const res = await api.createSale(payload);
      setSoldBy(null);
      setOccasion({ occasion: null, occasion_label: '', occasion_yearly: false });
      saleId = res.data?.id;
      savedItems = res.data?.items || [];
    } catch (err) {
      setSaving(false);
      showAlert('Could not save order', err.message || 'Please try again.');
      return;
    }

    // Dues payment: the order stands whatever happens here, and a failure is
    // told to staff once, never retried silently.
    let duesDone = 0;
    if (collectingDues) {
      const duesAmt = Math.round((parseFloat(duesCollect.amount) || 0) * 100) / 100;
      try {
        await api.addCreditPayment(customerId, {
          amount: duesAmt,
          method: duesMethod,
          location_id: activeLocation?.id,
          notes: 'Collected with order',
          exclude_sale_id: saleId || undefined,
        });
        duesDone = duesAmt;
      } catch (err) {
        showAlert('Order saved', `Order saved. The ₹${duesAmt} dues payment was not recorded — record it from the customer's page.`);
      }
    }

    // Step 2: the order now exists — from here on, any failure is an attachment
    // problem, not a save problem. Never tell the staff member the save failed
    // (that would invite a duplicate re-submit), and always navigate away so the
    // populated form can't be resubmitted. Each attachment (order-level and
    // per-item) uploads independently so one failing doesn't stop the rest.
    let failedCount = 0;
    for (const att of pendingAttachments) {
      try {
        await api.uploadSaleAttachment(saleId, att.uri, att.type, att.durationSeconds);
      } catch (err) {
        failedCount += 1;
      }
    }
    // savedItems[i] pairs with items[i] by position — the server preserves the
    // request array's order (see the ORDER BY id ASC comment on the create-sale
    // response), so this is the only way to learn each item's real sale_item_id.
    for (let i = 0; i < items.length; i++) {
      const itemAttachments = items[i]?.pendingAttachments || [];
      const savedItemId = savedItems[i]?.id;
      if (itemAttachments.length === 0 || !savedItemId) continue;
      for (const att of itemAttachments) {
        try {
          await api.uploadSaleAttachment(saleId, att.uri, att.type, att.durationSeconds, savedItemId);
        } catch (err) {
          failedCount += 1;
        }
      }
    }
    setSaving(false);

    if (failedCount > 0) {
      const noun = failedCount === 1 ? 'attachment' : 'attachments';
      showAlert(
        'Order logged',
        `The order was saved, but ${failedCount} ${noun} could not be uploaded. You can add ${failedCount === 1 ? 'it' : 'them'} again from the order later.`,
        () => navigation.goBack()
      );
    } else {
      const duesNote = duesDone > 0 ? ` ₹${duesDone.toFixed(0)} old dues collected.` : '';
      showAlert('Order logged', `The order has been added to the inbox.${duesNote}`, () => navigation.goBack());
    }
  };

  return (
    <>
      <ScrollView ref={scrollRef} style={styles.container} contentContainerStyle={styles.content}>
        <TouchableOpacity
          style={styles.pasteOrderButton}
          onPress={() => navigation.navigate('PasteOrder')}
          accessibilityRole="button"
          accessibilityLabel="Paste WhatsApp order"
        >
          <Ionicons name="logo-whatsapp" size={22} color={Colors.secondaryDark} />
          <Text style={styles.pasteOrderButtonText}>Paste WhatsApp order</Text>
          <Ionicons name="chevron-forward" size={20} color={Colors.secondaryDark} />
        </TouchableOpacity>
        <Text style={styles.sectionLabel}>Where did this order come from?</Text>
        <View style={styles.chipRow}>
          {CHANNELS.map((c) => (
            <TouchableOpacity
              key={c.key}
              style={[styles.chip, channel === c.key && styles.chipSelected]}
              onPress={() => selectChannel(c.key)}
            >
              <Ionicons name={c.icon} size={18} color={channel === c.key ? Colors.white : Colors.text} />
              <Text style={[styles.chipText, channel === c.key && styles.chipTextSelected]}>{c.label}</Text>
            </TouchableOpacity>
          ))}
        </View>

        <Text
          style={styles.sectionLabel}
          onLayout={(e) => { customerSectionY.current = e.nativeEvent.layout.y; }}
        >
          Customer (optional for now)
        </Text>
        <TextInput
          style={styles.input}
          placeholder="Phone number"
          keyboardType="phone-pad"
          value={customerPhone}
          onChangeText={handlePhoneChange}
        />
        {showCustomerSuggestions && customerSearchTarget === 'phone' && customerSuggestions.length > 0 && (
          <ScrollView style={styles.suggestionsBox} nestedScrollEnabled keyboardShouldPersistTaps="handled">
            {customerSuggestions.map((c, idx) => (
              <TouchableOpacity key={(c.phone || idx) + '-' + idx} style={styles.suggestionItem} onPress={() => selectCustomer(c)}>
                <Ionicons name={c.id ? 'person' : 'person-outline'} size={16} color={Colors.primary} />
                <View style={{ flex: 1, marginLeft: 8 }}>
                  <Text style={styles.suggestionName}>{c.name || 'Unknown'}</Text>
                  <Text style={styles.suggestionSub}>{c.phone}{Number(c.credit_balance) > 0 ? ` • Owes ₹${Math.round(c.credit_balance)}` : ''}</Text>
                </View>
              </TouchableOpacity>
            ))}
          </ScrollView>
        )}
        <TextInput style={styles.input} placeholder="Name" value={customerName} onChangeText={handleNameChange} />
        {customerId ? <SavedAsNote savedName={matchedCustomerName} typedName={customerName} /> : null}
        {showCustomerSuggestions && customerSearchTarget === 'name' && customerSuggestions.length > 0 && (
          <ScrollView style={styles.suggestionsBox} nestedScrollEnabled keyboardShouldPersistTaps="handled">
            {customerSuggestions.map((c, idx) => (
              <TouchableOpacity key={(c.phone || idx) + '-' + idx} style={styles.suggestionItem} onPress={() => selectCustomer(c)}>
                <Ionicons name={c.id ? 'person' : 'person-outline'} size={16} color={Colors.primary} />
                <View style={{ flex: 1, marginLeft: 8 }}>
                  <Text style={styles.suggestionName}>{c.name || 'Unknown'}</Text>
                  <Text style={styles.suggestionSub}>{c.phone}{Number(c.credit_balance) > 0 ? ` • Owes ₹${Math.round(c.credit_balance)}` : ''}</Text>
                </View>
              </TouchableOpacity>
            ))}
          </ScrollView>
        )}

        {customerId && customerDues > 0 && (
          <OldDuesCard
            dueAmount={customerDues}
            value={duesCollect}
            onCollect={() => setShowDuesSheet(true)}
            onRemove={() => setDuesCollect(EMPTY_DUES)}
          />
        )}

        <Text style={styles.sectionLabel}>What are they ordering?</Text>
        {items.map((it, idx) => {
          const itemAttCount = (it.pendingAttachments || []).length;
          return (
            <View key={idx} style={styles.itemRow}>
              <Text style={styles.itemText}>{it.product_name} × {it.quantity} — ₹{it.unit_price}</Text>
              <TouchableOpacity onPress={() => pickItemPhoto(idx)} style={styles.itemIconBtn}>
                <Ionicons name="camera-outline" size={18} color={Colors.textSecondary} />
              </TouchableOpacity>
              <TouchableOpacity onPress={() => setItemVoiceModalIdx(idx)} style={styles.itemIconBtn}>
                <Ionicons name="mic-outline" size={18} color={Colors.textSecondary} />
              </TouchableOpacity>
              {itemAttCount > 0 && (
                <TouchableOpacity onPress={() => clearItemAttachments(idx)} style={styles.itemAttachmentBadge}>
                  <Text style={styles.itemAttachmentBadgeText}>{itemAttCount}</Text>
                </TouchableOpacity>
              )}
              <TouchableOpacity onPress={() => removeItem(idx)}>
                <Ionicons name="close-circle" size={20} color={Colors.textLight} />
              </TouchableOpacity>
            </View>
          );
        })}

        {/* Per-item voice note — one small modal reused for whichever item's mic icon was tapped. */}
        <Modal visible={itemVoiceModalIdx !== null} transparent animationType="slide" onRequestClose={() => setItemVoiceModalIdx(null)}>
          <View style={styles.modalOverlay} onTouchStart={bumpActivity}>
            <View style={styles.modalContent}>
              <View style={styles.modalHeader}>
                <Text style={styles.modalTitle}>
                  Voice note for {itemVoiceModalIdx !== null ? items[itemVoiceModalIdx]?.product_name : ''}
                </Text>
                <TouchableOpacity onPress={() => setItemVoiceModalIdx(null)}>
                  <Ionicons name="close" size={24} color={Colors.text} />
                </TouchableOpacity>
              </View>
              {itemVoiceModalIdx !== null && (
                <VoiceNoteRecorder
                  onRecorded={(uri, durationSeconds) => addItemVoiceNote(itemVoiceModalIdx, uri, durationSeconds)}
                />
              )}
            </View>
          </View>
        </Modal>
        <TextInput
          style={styles.input}
          placeholder="Search products…"
          value={productSearch}
          onChangeText={handleProductSearchChange}
        />
        {showProductSuggestions && productSuggestions.length > 0 && (
          <ScrollView style={styles.suggestionsBox} nestedScrollEnabled keyboardShouldPersistTaps="handled">
            {productSuggestions.map((p) => (
              <TouchableOpacity key={p.id} style={styles.suggestionItem} onPress={() => selectProduct(p)}>
                <Ionicons name="pricetag-outline" size={16} color={Colors.primary} />
                <View style={{ flex: 1, marginLeft: 8 }}>
                  <Text style={styles.suggestionName}>{p.name}</Text>
                  <Text style={styles.suggestionSub}>₹{p.selling_price}</Text>
                </View>
              </TouchableOpacity>
            ))}
          </ScrollView>
        )}
        <Text style={styles.sectionHint}>Or add a one-off item not in the catalog:</Text>
        <View style={styles.customItemRow}>
          <TextInput style={[styles.input, styles.customItemInput]} placeholder="Item / description" value={customItemName} onChangeText={setCustomItemName} />
          <TextInput style={[styles.input, styles.priceInput]} placeholder="₹" keyboardType="numeric" value={customItemPrice} onChangeText={setCustomItemPrice} />
          <TouchableOpacity style={styles.addButton} onPress={addCustomItem}>
            <Ionicons name="add" size={22} color={Colors.white} />
          </TouchableOpacity>
        </View>
        <TextInput
          style={[styles.input, styles.noteInput]}
          placeholder="Or just jot a note if details are still being worked out…"
          value={note}
          onChangeText={setNote}
          multiline
        />

        {isOwner && (
          <View style={styles.field}>
            <Text style={styles.label}>Vendor (optional)</Text>
            {vendorId ? (
              <View style={styles.chipRow}>
                <TouchableOpacity
                  style={[styles.chip, styles.chipSelected]}
                  onPress={clearVendor}
                  accessibilityRole="button"
                  accessibilityLabel={`Vendor ${vendorName || ''}. Tap to remove`}
                >
                  <Ionicons name="storefront-outline" size={18} color={Colors.white} />
                  <Text style={[styles.chipText, styles.chipTextSelected]}>{vendorName || 'Vendor'}</Text>
                  <Ionicons name="close" size={18} color={Colors.white} />
                </TouchableOpacity>
              </View>
            ) : (
              <View>
                {vendors.length > 0 && (
                  <TextInput
                    style={styles.input}
                    value={vendorSearch}
                    onChangeText={setVendorSearch}
                    placeholder="Find a vendor"
                    placeholderTextColor={Colors.textLight}
                  />
                )}
                <View style={styles.chipRow}>
                  {vendors
                    .filter((v) => !vendorSearch.trim() || String(v.name).toLowerCase().includes(vendorSearch.trim().toLowerCase()))
                    .slice(0, 8)
                    .map((v) => (
                      <TouchableOpacity key={v.id} style={styles.chip} onPress={() => pickVendor(v)} accessibilityRole="button">
                        <Text style={styles.chipText}>{v.name}</Text>
                      </TouchableOpacity>
                    ))}
                  <TouchableOpacity
                    style={styles.chip}
                    onPress={() => { setNewVendorOpen(true); setNewVendorName(vendorSearch.trim()); }}
                    accessibilityRole="button"
                  >
                    <Ionicons name="add" size={18} color={Colors.text} />
                    <Text style={styles.chipText}>New vendor</Text>
                  </TouchableOpacity>
                </View>
                {newVendorOpen && (
                  <View style={[styles.customItemRow, { marginTop: Spacing.sm }]}>
                    <TextInput
                      style={[styles.input, styles.customItemInput]}
                      value={newVendorName}
                      onChangeText={setNewVendorName}
                      placeholder="New vendor's name"
                      placeholderTextColor={Colors.textLight}
                      autoFocus
                    />
                    <TouchableOpacity
                      style={[styles.smallActionButton, (!newVendorName.trim() || addingVendor) && styles.saveButtonDisabled]}
                      onPress={addNewVendor}
                      disabled={!newVendorName.trim() || addingVendor}
                      accessibilityRole="button"
                    >
                      {addingVendor ? <ActivityIndicator color={Colors.white} /> : <Text style={styles.smallActionButtonText}>Add</Text>}
                    </TouchableOpacity>
                  </View>
                )}
              </View>
            )}
            {(vendorId || vendorOrderRef) ? (
              <View style={{ marginTop: Spacing.sm }}>
                <Text style={styles.label}>Their order no. (optional)</Text>
                <TextInput
                  style={styles.input}
                  value={vendorOrderRef}
                  onChangeText={setVendorOrderRef}
                  placeholder="e.g. 1234"
                  placeholderTextColor={Colors.textLight}
                />
              </View>
            ) : null}
          </View>
        )}

        <Text style={styles.sectionLabel}>Payment</Text>
        <View style={styles.chipRow}>
          <TouchableOpacity style={[styles.chip, paymentMode === 'unpaid' && styles.chipSelected]} onPress={() => selectPaymentMode('unpaid')}>
            <Text style={[styles.chipText, paymentMode === 'unpaid' && styles.chipTextSelected]}>Not paid yet</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[styles.chip, paymentMode === 'paid_full' && styles.chipSelected]} onPress={() => selectPaymentMode('paid_full')}>
            <Text style={[styles.chipText, paymentMode === 'paid_full' && styles.chipTextSelected]}>Paid in full</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[styles.chip, paymentMode === 'partial' && styles.chipSelected]} onPress={() => selectPaymentMode('partial')}>
            <Text style={[styles.chipText, paymentMode === 'partial' && styles.chipTextSelected]}>Partial payment</Text>
          </TouchableOpacity>
        </View>
        {paymentMode !== 'unpaid' && (
          <View>
            <View style={styles.chipRow}>
              {PAYMENT_METHODS.map((m) => (
                <TouchableOpacity
                  key={m.key}
                  style={[styles.chip, paymentMethod === m.key && styles.chipSelected]}
                  onPress={() => setPaymentMethod(m.key)}
                >
                  <Ionicons name={m.icon} size={18} color={paymentMethod === m.key ? Colors.white : Colors.text} />
                  <Text style={[styles.chipText, paymentMethod === m.key && styles.chipTextSelected]}>{m.label}</Text>
                </TouchableOpacity>
              ))}
            </View>
            {paymentMode === 'paid_full' && (
              <Text style={styles.paymentNote}>Prefilled from item totals — edit if it's not quite right.</Text>
            )}
            <TextInput
              style={styles.input}
              placeholder="Amount paid (₹)"
              keyboardType="numeric"
              value={paymentAmount}
              onChangeText={setPaymentAmount}
            />
          </View>
        )}

        {isOwner && (fromPaste || advanceOpen || advanceAmount !== '') && (
          <View style={{ marginTop: Spacing.sm }}>
            <Text style={styles.label}>Advance you received (optional)</Text>
            <View style={styles.customItemRow}>
              <TextInput
                style={[styles.input, styles.priceInput]}
                placeholder="₹ amount"
                placeholderTextColor={Colors.textLight}
                keyboardType="numeric"
                value={advanceAmount}
                onChangeText={setAdvanceAmount}
              />
              {[{ key: 'cash', label: 'Cash' }, { key: 'upi', label: 'UPI' }].map((m) => (
                <TouchableOpacity
                  key={m.key}
                  style={[styles.chip, styles.advanceChip, advanceMethod === m.key && styles.chipSelected]}
                  onPress={() => setAdvanceMethod(m.key)}
                  accessibilityRole="button"
                  accessibilityState={{ selected: advanceMethod === m.key }}
                >
                  <Text style={[styles.chipText, advanceMethod === m.key && styles.chipTextSelected]}>{m.label}</Text>
                </TouchableOpacity>
              ))}
            </View>
            <Text style={styles.paymentNote}>Money you took yourself. It does not go in the cash register.</Text>
          </View>
        )}
        {isOwner && !(fromPaste || advanceOpen || advanceAmount !== '') && (
          <TouchableOpacity onPress={() => setAdvanceOpen(true)} style={styles.linkButton} accessibilityRole="button">
            <Text style={styles.linkButtonText}>+ Advance you received</Text>
          </TouchableOpacity>
        )}

        {paymentMode !== 'paid_full' && (
          <View>
            <Text style={styles.sectionLabel}>Rest of the payment</Text>
            <View style={styles.chipRow}>
              {[
                { key: 'open', label: 'Counter or owner' },
                ...(fulfilment === 'delivery' ? [{ key: 'cod', label: 'Rider collects on delivery' }] : []),
                { key: 'dues', label: "Add to customer's dues" },
              ].map((c) => (
                <TouchableOpacity
                  key={c.key}
                  style={[styles.chip, balanceChoice === c.key && styles.chipSelected]}
                  onPress={() => chooseBalance(c.key)}
                  accessibilityRole="button"
                  accessibilityState={{ selected: balanceChoice === c.key }}
                >
                  <Text style={[styles.chipText, balanceChoice === c.key && styles.chipTextSelected]}>{c.label}</Text>
                </TouchableOpacity>
              ))}
            </View>
            {balanceChoice === 'today' && (
              <Text style={styles.paymentNote}>Optional — skip it if you're not sure.</Text>
            )}
            {balanceChoice === 'open' && (
              <Text style={styles.restNote}>Whoever is paid takes it: the counter or the owner. The rider does not collect.</Text>
            )}
            {balanceChoice === 'cod' && fulfilment === 'delivery' && (() => {
              const total = computeItemsTotal();
              const paidNow = paymentMode !== 'unpaid' ? (parseFloat(paymentAmount) || 0) : 0;
              const adv = isOwner ? (parseFloat(advanceAmount) || 0) : 0;
              const left = Math.max(0, Math.round((total - paidNow - adv) * 100) / 100);
              if (pastedCodAmount == null || Math.abs(pastedCodAmount - left) < 1) {
                return <Text style={styles.restNote}>The rider collects ₹{left.toFixed(0)} on delivery.</Text>;
              }
              return (
                <View style={styles.warningBox}>
                  <Ionicons name="warning-outline" size={20} color={Colors.text} />
                  <Text style={styles.warningText}>
                    The message says the rider collects ₹{pastedCodAmount.toFixed(0)}, but ₹{left.toFixed(0)} is left on this order. Check the price and the payment.
                  </Text>
                </View>
              );
            })()}
            {balanceChoice === 'dues' && (
              customerId ? (
                <View style={styles.duesCustomerBox}>
                  <Ionicons name="person" size={18} color={Colors.primary} />
                  <Text style={styles.duesCustomerText}>
                    {customerName || matchedCustomerName || 'Customer'}{customerPhone ? ` · ${customerPhone}` : ''} · {customerDues > 0 ? `Owes ₹${Math.round(customerDues)}` : 'No old dues'}
                  </Text>
                </View>
              ) : (
                <View>
                  <Text style={styles.restNote}>Pick the customer who owes this. Search by phone or name above.</Text>
                  {canAddNewCustomer && (
                    <TouchableOpacity
                      style={[styles.photoButton, addingCustomer && { opacity: 0.5 }]}
                      onPress={addNewCustomer}
                      disabled={addingCustomer}
                      accessibilityRole="button"
                    >
                      {addingCustomer
                        ? <ActivityIndicator color={Colors.primary} />
                        : <Ionicons name="person-add-outline" size={20} color={Colors.text} />}
                      <Text style={styles.photoButtonText}>Add {customerName.trim()} as a new customer</Text>
                    </TouchableOpacity>
                  )}
                </View>
              )
            )}
          </View>
        )}

        <Text style={styles.sectionLabel}>Pickup or delivery?</Text>
        <View style={styles.chipRow}>
          <TouchableOpacity style={[styles.chip, fulfilment === 'pickup' && styles.chipSelected]} onPress={() => chooseFulfilment('pickup')}>
            <Text style={[styles.chipText, fulfilment === 'pickup' && styles.chipTextSelected]}>Pickup</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[styles.chip, fulfilment === 'delivery' && styles.chipSelected]} onPress={() => chooseFulfilment('delivery')}>
            <Text style={[styles.chipText, fulfilment === 'delivery' && styles.chipTextSelected]}>Delivery</Text>
          </TouchableOpacity>
        </View>

        {fulfilment === 'delivery' && (
          <View>
            <Text style={styles.sectionLabel}>Recipient (if different from customer)</Text>
            <TextInput style={styles.input} placeholder="Recipient name" value={receiverName} onChangeText={setReceiverName} />
            <TextInput style={styles.input} placeholder="Recipient phone" keyboardType="phone-pad" value={receiverPhone} onChangeText={setReceiverPhone} />
            <SavedAddressChips customerId={customerId} receiverId={null} onPick={setDeliveryAddress} />
            <TextInput style={styles.input} placeholder="Delivery address" value={deliveryAddress} onChangeText={setDeliveryAddress} multiline />
            <Text style={styles.sectionHint}>Delivery route (optional)</Text>
            <RoutePicker value={routeId} onChange={setRouteId} locationId={activeLocation?.id} />
          </View>
        )}

        <Text style={styles.sectionLabel}>Occasion (optional)</Text>
        <OccasionPicker value={occasion} onChange={setOccasion} />

        <Text style={styles.sectionLabel}>When is this needed? (optional)</Text>
        <View style={styles.dateTimeRow}>
          <TouchableOpacity style={styles.dateTimeButton} onPress={() => setShowDatePicker(true)}>
            <Ionicons name="calendar-outline" size={18} color={scheduledDate ? Colors.primary : Colors.textLight} />
            <Text style={[styles.dateTimeButtonText, !scheduledDate && { color: Colors.textLight }]}>
              {scheduledDate || 'Select Date'}
            </Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.dateTimeButton} onPress={() => setShowTimePicker(true)}>
            <Ionicons name="time-outline" size={18} color={scheduledTime ? Colors.primary : Colors.textLight} />
            <Text style={[styles.dateTimeButtonText, !scheduledTime && { color: Colors.textLight }]}>
              {scheduledTime || 'Select Time'}
            </Text>
          </TouchableOpacity>
        </View>
        {(scheduledDate || scheduledTime) && (
          <TouchableOpacity onPress={() => { setScheduledDate(''); setScheduledTime(''); }}>
            <Text style={styles.clearLink}>Clear date/time</Text>
          </TouchableOpacity>
        )}

        <Text style={styles.sectionLabel}>Rush order?</Text>
        <View style={styles.chipRow}>
          <TouchableOpacity style={[styles.chip, priority === 'normal' && styles.chipSelected]} onPress={() => setPriority('normal')}>
            <Text style={[styles.chipText, priority === 'normal' && styles.chipTextSelected]}>Normal</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[styles.chip, priority === 'rush' && styles.chipSelected]} onPress={() => setPriority('rush')}>
            <Text style={[styles.chipText, priority === 'rush' && styles.chipTextSelected]}>Rush</Text>
          </TouchableOpacity>
        </View>

        <Text style={styles.sectionLabel}>Will you prepare/complete this order yourself right now?</Text>
        <View style={styles.chipRow}>
          <TouchableOpacity style={[styles.chip, !skipAssignment && styles.chipSelected]} onPress={() => setSkipAssignment(false)}>
            <Text style={[styles.chipText, !skipAssignment && styles.chipTextSelected]}>No</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[styles.chip, skipAssignment && styles.chipSelected]} onPress={() => setSkipAssignment(true)}>
            <Text style={[styles.chipText, skipAssignment && styles.chipTextSelected]}>Yes</Text>
          </TouchableOpacity>
        </View>
        {skipAssignment && (
          <Text style={styles.paymentNote}>This order will skip the florist queue and be marked ready immediately.</Text>
        )}

        <Text style={styles.sectionLabel}>Reference photo or voice note (optional)</Text>
        <TouchableOpacity style={styles.photoButton} onPress={pickReferencePhoto}>
          <Ionicons name="camera" size={20} color={Colors.text} />
          <Text style={styles.photoButtonText}>Add reference photo</Text>
        </TouchableOpacity>
        <VoiceNoteRecorder
          onRecorded={(uri, durationSeconds) => setPendingAttachments((prev) => [...prev, { uri, type: 'voice_note', durationSeconds }])}
        />
        {pendingAttachments.map((a, i) => (
          <Text key={i} style={styles.attachmentNote}>
            {a.type === 'photo' ? '📷 Photo attached' : `🎤 Voice note recorded (${a.durationSeconds}s)`} — will attach on save
          </Text>
        ))}

        {duesCollect.enabled && customerId && customerDues > 0 && !duesAmountError(customerDues, duesCollect) && (() => {
          const dues = Math.round((parseFloat(duesCollect.amount) || 0) * 100) / 100;
          const nowPaid = paymentMode !== 'unpaid' ? Math.round((parseFloat(paymentAmount) || 0) * 100) / 100 : 0;
          const take = takeNowSummary(nowPaid > 0 ? [{ method: paymentMethod, amount: nowPaid }] : [], dues, duesCollect.method === 'upi' ? 'upi' : 'cash');
          return (
            <View style={{ marginTop: Spacing.sm }}>
              <Text style={{ fontSize: FontSize.md, color: Colors.textSecondary }}>Old dues: ₹{dues.toFixed(2)}</Text>
              <Text style={{ fontSize: FontSize.lg, fontWeight: '800', color: Colors.text }}>{take.total}</Text>
              {take.detail ? <Text style={{ fontSize: FontSize.md, fontWeight: '700', color: Colors.text }}>{take.detail}</Text> : null}
            </View>
          );
        })()}

        <SoldByPicker locationId={activeLocation?.id} value={soldBy} onChange={setSoldBy} />

        <TouchableOpacity
          style={[styles.saveButton, !canSave && styles.saveButtonDisabled]}
          onPress={guardSubmit(handleSave)}
          disabled={!canSave}
        >
          {saving ? <ActivityIndicator color={Colors.white} /> : <Text style={styles.saveButtonText}>Save Order</Text>}
        </TouchableOpacity>
      </ScrollView>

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
        value={datePickerDate}
        onConfirm={handleTimeConfirm}
        onCancel={() => setShowTimePicker(false)}
      />
      <CollectDuesSheet
        visible={showDuesSheet}
        customer={customerId && customerDues > 0 ? { id: customerId, name: customerName, credit_balance: customerDues } : null}
        locationId={activeLocation?.id}
        onClose={() => setShowDuesSheet(false)}
        onDone={({ newBalance }) => {
          setShowDuesSheet(false);
          setDuesCollect(EMPTY_DUES);
          setCustomerDues(newBalance);
        }}
        onAddToOrder={({ amount, method }) => {
          setShowDuesSheet(false);
          setDuesCollect({ enabled: true, amount: String(amount), method });
        }}
        initial={duesCollect.enabled ? duesCollect : undefined}
      />
      <OpenRegisterSheet
        visible={showOpenRegister}
        locationId={activeLocation?.id}
        actionLabel="save order"
        onClose={() => setShowOpenRegister(false)}
        onOpened={() => {
          setShowOpenRegister(false);
          guardSubmit(handleSave)();
        }}
      />
    </>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  content: { padding: Spacing.md, paddingBottom: 60, alignSelf: 'center', maxWidth: 800, width: '100%' },
  pasteOrderButton: {
    flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, minHeight: 52, paddingHorizontal: Spacing.md,
    borderRadius: BorderRadius.lg, borderWidth: 1, borderColor: Colors.secondary, backgroundColor: Colors.secondaryLight,
  },
  pasteOrderButtonText: { flex: 1, fontSize: FontSize.md, fontWeight: '700', color: Colors.text },
  sectionLabel: { fontSize: FontSize.sm, fontWeight: '700', color: Colors.textSecondary, marginTop: Spacing.lg, marginBottom: Spacing.sm, textTransform: 'uppercase' },
  sectionHint: { fontSize: FontSize.xs, color: Colors.textLight, marginBottom: Spacing.sm },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 10, paddingHorizontal: 14, borderRadius: BorderRadius.lg, backgroundColor: Colors.surface, borderWidth: 1, borderColor: Colors.border, minHeight: 44 },
  chipSelected: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  chipText: { fontSize: FontSize.md, color: Colors.text, fontWeight: '600' },
  chipTextSelected: { color: Colors.white },
  input: { backgroundColor: Colors.surface, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, padding: 12, fontSize: FontSize.md, marginBottom: Spacing.sm },
  noteInput: { minHeight: 60, textAlignVertical: 'top' },
  itemRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 8, gap: 4 },
  itemText: { fontSize: FontSize.md, color: Colors.text, flex: 1 },
  itemIconBtn: { padding: 4 },
  itemAttachmentBadge: { backgroundColor: Colors.primary + '20', borderRadius: 10, minWidth: 20, height: 20, justifyContent: 'center', alignItems: 'center', paddingHorizontal: 4 },
  itemAttachmentBadgeText: { fontSize: FontSize.xs, fontWeight: '700', color: Colors.primary },
  modalOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end' },
  modalContent: { backgroundColor: Colors.surface, borderTopLeftRadius: 20, borderTopRightRadius: 20, padding: Spacing.lg, paddingBottom: Spacing.xl },
  modalHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: Spacing.md },
  modalTitle: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text, flex: 1, marginRight: Spacing.sm },
  customItemRow: { flexDirection: 'row', gap: 8, alignItems: 'center' },
  customItemInput: { flex: 2 },
  priceInput: { flex: 1 },
  addButton: { backgroundColor: Colors.primary, borderRadius: BorderRadius.md, width: 44, height: 44, justifyContent: 'center', alignItems: 'center', marginBottom: Spacing.sm },
  photoButton: { flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: Colors.surface, borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.lg, paddingVertical: 12, paddingHorizontal: Spacing.md, marginBottom: Spacing.sm },
  photoButtonText: { fontSize: FontSize.md, color: Colors.text, fontWeight: '600' },
  attachmentNote: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: 4 },
  saveButton: { backgroundColor: Colors.primary, borderRadius: BorderRadius.lg, paddingVertical: 16, alignItems: 'center', marginTop: Spacing.xl },
  saveButtonDisabled: { backgroundColor: Colors.border },
  saveButtonText: { color: Colors.white, fontSize: FontSize.lg, fontWeight: '700' },

  // Customer / product search dropdowns — rendered inline (not absolutely positioned)
  // since this screen is a single-column ScrollView, unlike QuickCheckoutScreen's
  // two-column layout.
  suggestionsBox: {
    backgroundColor: Colors.surface, borderRadius: BorderRadius.md,
    borderWidth: 1, borderColor: Colors.border,
    marginTop: -4, marginBottom: Spacing.sm, maxHeight: 180,
  },
  suggestionItem: { flexDirection: 'row', alignItems: 'center', padding: 12, borderBottomWidth: 1, borderBottomColor: Colors.border },
  suggestionName: { fontSize: FontSize.sm, fontWeight: '700', color: Colors.text },
  suggestionSub: { fontSize: FontSize.xs, color: Colors.textSecondary },

  paymentNote: { fontSize: FontSize.xs, color: Colors.textLight, marginBottom: Spacing.sm },

  dateTimeRow: { flexDirection: 'row', gap: 8 },
  dateTimeButton: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: Colors.surface, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, padding: 12, marginBottom: Spacing.sm },
  dateTimeButtonText: { fontSize: FontSize.md, color: Colors.text },
  clearLink: { fontSize: FontSize.sm, color: Colors.error, marginTop: -4, marginBottom: Spacing.sm },

  field: { marginBottom: Spacing.md },
  smallActionButton: { backgroundColor: Colors.primary, borderRadius: BorderRadius.md, minWidth: 72, height: 48, paddingHorizontal: Spacing.md, justifyContent: 'center', alignItems: 'center', marginBottom: Spacing.sm },
  smallActionButtonText: { color: Colors.white, fontSize: FontSize.md, fontWeight: '700' },
  advanceChip: { marginBottom: Spacing.sm },
  linkButton: { minHeight: 44, justifyContent: 'center', alignSelf: 'flex-start', marginTop: Spacing.xs },
  linkButtonText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.primary },
  restNote: { fontSize: FontSize.md, color: Colors.textSecondary, marginTop: Spacing.sm, marginBottom: Spacing.sm },
  warningBox: { flexDirection: 'row', alignItems: 'flex-start', gap: Spacing.sm, backgroundColor: Colors.warningLight, borderWidth: 1, borderColor: Colors.warning, borderRadius: BorderRadius.md, padding: Spacing.md, marginTop: Spacing.sm },
  warningText: { flex: 1, fontSize: FontSize.md, color: Colors.text },
  duesCustomerBox: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, backgroundColor: Colors.surface, borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md, padding: Spacing.md, marginTop: Spacing.sm },
  duesCustomerText: { flex: 1, fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  label: { fontSize: FontSize.sm, fontWeight: '700', color: Colors.textSecondary, marginBottom: 4 },
});
