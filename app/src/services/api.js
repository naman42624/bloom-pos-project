/**
 * BloomCart POS — API Service
 */
import { Platform } from 'react-native';
import { friendlyMessage, NETWORK_MESSAGE } from '../utils/friendlyError';
import { accountingQuery } from '../utils/accountingRules';
import { deviceHeaders } from '../utils/deviceIdentity';
import { shiftCardFor } from '../utils/shiftGate';

// const LAN_IP = '159.89.173.40';

function getBaseUrl() {
  if (process.env.EXPO_PUBLIC_API_URL) {
    return process.env.EXPO_PUBLIC_API_URL;
  }
  // Fallback for local development
  if (Platform.OS === 'web' && __DEV__) {
    return 'http://localhost:3001/api';
  }
  return `https://api.gifttojalandhar.com/api`;
}

export const API_BASE_URL = getBaseUrl();

export function getApiOrigin() {
  try {
    return new URL(API_BASE_URL).origin;
  } catch (e) {
    return API_BASE_URL.replace(/\/api\/?$/, '');
  }
}

class ApiService {
  constructor() {
    this.token = null;
    this.shiftRefusalListener = null;
  }

  // AuthContext listens here: a 403 OFF_SHIFT / OFF_WIFI from any request
  // shows the Off shift / Off Wi-Fi card (spec 2026-12-23 §4.6).
  setShiftRefusalListener(listener) {
    this.shiftRefusalListener = listener;
  }

  // usedToken: the session the request went out with. An answer that comes
  // back after a log out or a PIN switch says nothing about the new person.
  noteShiftRefusal(failure, usedToken) {
    const card = shiftCardFor(failure);
    if (!card || !usedToken || usedToken !== this.token || !this.shiftRefusalListener) return;
    try {
      this.shiftRefusalListener(card);
    } catch (e) {
      console.warn('Shift card listener failed:', e && e.message);
    }
  }

  setToken(token) {
    this.token = token;
  }

  clearToken() {
    this.token = null;
  }

  getMediaUrl(path) {
    if (!path) return null;
    if (/^https?:\/\//i.test(path)) return path;
    const normalized = String(path).startsWith('/') ? String(path) : `/${String(path)}`;
    return `${getApiOrigin()}${normalized}`;
  }

  // options.skipShiftCard: this caller shows the gate's answer itself (Start shift).
  async request(endpoint, options = {}) {
    const url = `${API_BASE_URL}${endpoint}`;
    const isFormData = options.body instanceof FormData;
    const { skipShiftCard, ...fetchOptions } = options;
    const usedToken = this.token && !options.noAuth ? this.token : null;
    const headers = {
      ...(isFormData ? {} : { 'Content-Type': 'application/json' }),
      ...(await deviceHeaders()),
      ...options.headers,
    };

    if (usedToken) {
      headers['Authorization'] = `Bearer ${usedToken}`;
    }

    try {
      const response = await fetch(url, { ...fetchOptions, headers });
      // A proxy error page (502/504 from Nginx) is HTML, not JSON
      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        const failure = {
          status: response.status,
          message: data.message || '',
          errors: data.errors,
          code: data.code,
          body: data,
        };
        if (!skipShiftCard) this.noteShiftRefusal(failure, usedToken);
        // D45: staff see what happened and what to do (utils/friendlyError.js)
        throw { ...failure, raw_message: failure.message, message: friendlyMessage(failure) };
      }

      return data;
    } catch (error) {
      if (error.status) throw error;
      throw {
        status: 0,
        raw_message: String((error && error.message) || error || ''),
        message: NETWORK_MESSAGE,
      };
    }
  }

  // Multipart upload with the session and device headers (fetch sets the
  // multipart Content-Type itself).
  async postForm(url, formData) {
    const usedToken = this.token;
    const headers = { ...(await deviceHeaders()) };
    if (usedToken) headers['Authorization'] = `Bearer ${usedToken}`;
    const response = await fetch(url, { method: 'POST', headers, body: formData });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      this.noteShiftRefusal({ status: response.status, code: data.code }, usedToken);
      throw { status: response.status, code: data.code, raw_message: data.message, errors: data.errors, message: friendlyMessage({ status: response.status, message: data.message || 'Upload failed', errors: data.errors }) };
    }
    return data;
  }

  // ─── Shift pass (/api/shift) ────────────────────────────────
  // Which card to show: { required, wifi_check, state, pass, ended_reason, ended_at }.
  shiftStatus() {
    return this.request('/shift/status');
  }

  // The phone scanned (or typed) the code on the counter screen. The screen
  // shows the gate's answer itself (e.g. not on the shop Wi-Fi).
  startShift(locationId, code) {
    return this.request('/shift/start', {
      method: 'POST',
      body: JSON.stringify({ location_id: locationId, code }),
      skipShiftCard: true,
    });
  }

  // Log out on this phone ends its pass.
  leaveShift() {
    return this.request('/shift/leave', { method: 'POST', skipShiftCard: true });
  }

  // The Start shift code. On a shop device it is asked for with the device
  // key only (no sign-in), so it also works on a signed-out or locked
  // counter screen. Owner/manager without a key ask with their sign-in.
  shiftCode({ locationId, keyOnly } = {}) {
    if (keyOnly) return this.request('/shift/code', { noAuth: true, skipShiftCard: true });
    return this.request(`/shift/code${locationId ? `?location_id=${encodeURIComponent(locationId)}` : ''}`, { skipShiftCard: true });
  }

  // A shop device keeps the shop's internet address fresh (spec §9 item 6).
  shiftPing() {
    return this.request('/shift/ping', { skipShiftCard: true });
  }

  shopDevices() {
    return this.request('/shift/shop-devices');
  }

  // Answers { id, key } once; the key is kept on this device only.
  approveShopDevice(locationId, name) {
    return this.request('/shift/shop-devices', { method: 'POST', body: JSON.stringify({ location_id: locationId, name }) });
  }

  removeShopDevice(id) {
    return this.request(`/shift/shop-devices/${id}`, { method: 'DELETE' });
  }

  shopAddresses(locationId) {
    return this.request(`/shift/addresses?location_id=${encodeURIComponent(locationId)}`);
  }

  shiftPasses(locationId) {
    return this.request(`/shift/passes?location_id=${encodeURIComponent(locationId)}`);
  }

  endShiftPass(id) {
    return this.request(`/shift/passes/${id}/end`, { method: 'POST' });
  }

  // ─── Auth ────────────────────────────────────────────────
  getSetupStatus() {
    return this.request('/auth/setup-status');
  }

  ownerSetup(data) {
    return this.request('/auth/setup', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  register(data) {
    return this.request('/auth/register', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  login(phone, password) {
    return this.request('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ phone, password }),
    });
  }

  staffLogin(employeeCode, pin) {
    return this.request('/auth/staff-login', {
      method: 'POST',
      body: JSON.stringify({ employee_code: employeeCode, pin }),
    });
  }

  // Helper join link (public): who the link is for, then set the PIN.
  getJoinInfo(token) {
    return this.request(`/auth/join/${encodeURIComponent(token)}`, { noAuth: true });
  }

  joinWithPin(token, pin) {
    return this.request('/auth/join', {
      method: 'POST',
      body: JSON.stringify({ token, pin }),
      noAuth: true,
    });
  }

  getStaffRoster(locationId) {
    return this.request(`/auth/staff-roster?location_id=${locationId}`);
  }

  getProfile() {
    return this.request('/auth/me');
  }

  updateProfile(data) {
    return this.request('/auth/profile', {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  }

  changePassword(currentPassword, newPassword) {
    return this.request('/auth/password', {
      method: 'PUT',
      body: JSON.stringify({ currentPassword, newPassword }),
    });
  }

  // ─── Users ───────────────────────────────────────────────
  getUsers(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this.request(`/users${query ? `?${query}` : ''}`);
  }

  getUser(id) {
    return this.request(`/users/${id}`);
  }

  createUser(data) {
    return this.request('/users', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  updateUser(id, data) {
    return this.request(`/users/${id}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  }

  resetUserPassword(id, newPassword) {
    return this.request(`/users/${id}/reset-password`, {
      method: 'PUT',
      body: JSON.stringify({ newPassword }),
    });
  }

  changeUserRole(id, role) {
    return this.request(`/users/${id}/change-role`, {
      method: 'PUT',
      body: JSON.stringify({ role }),
    });
  }

  setUserPin(userId, pin) {
    return this.request(`/users/${userId}/pin`, {
      method: 'PUT',
      body: JSON.stringify({ pin }),
    });
  }

  // One-time join link + QR for a helper. A new one cancels the old one.
  createHelperJoinLink(userId) {
    return this.request(`/users/${userId}/join-link`, { method: 'POST' });
  }

  // ─── Locations ───────────────────────────────────────────
  getLocations() {
    return this.request('/locations');
  }

  getLocation(id) {
    return this.request(`/locations/${id}`);
  }

  createLocation(data) {
    return this.request('/locations', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  updateLocation(id, data) {
    return this.request(`/locations/${id}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  }

  assignStaff(locationId, userIds) {
    return this.request(`/locations/${locationId}/assign`, {
      method: 'POST',
      body: JSON.stringify({ user_ids: userIds }),
    });
  }

  unassignStaff(locationId, userIds) {
    return this.request(`/locations/${locationId}/unassign`, {
      method: 'POST',
      body: JSON.stringify({ user_ids: userIds }),
    });
  }

  // ─── Settings ────────────────────────────────────────────
  getSettings() {
    return this.request('/settings');
  }

  // Round-off and GST rates every staff screen needs to match the server bill
  getBillSettings() {
    return this.request('/settings/bill');
  }

  updateSettings(settings) {
    return this.request('/settings', {
      method: 'PUT',
      body: JSON.stringify({ settings }),
    });
  }

  getTaxRates() {
    return this.request('/settings/tax-rates');
  }

  getShopInfo() {
    return this.request('/settings/shop-info');
  }

  createTaxRate(data) {
    return this.request('/settings/tax-rates', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  updateTaxRate(id, data) {
    return this.request(`/settings/tax-rates/${id}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  }

  // ─── Health ──────────────────────────────────────────────
  healthCheck() {
    return this.request('/health');
  }

  // ─── Material Categories ────────────────────────────────
  getCategories(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this.request(`/categories${query ? `?${query}` : ''}`);
  }

  getCategory(id) {
    return this.request(`/categories/${id}`);
  }

  createCategory(data) {
    return this.request('/categories', { method: 'POST', body: JSON.stringify(data) });
  }

  updateCategory(id, data) {
    return this.request(`/categories/${id}`, { method: 'PUT', body: JSON.stringify(data) });
  }

  deleteCategory(id) {
    return this.request(`/categories/${id}`, { method: 'DELETE' });
  }

  // ─── Materials ──────────────────────────────────────────
  getMaterials(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this.request(`/materials${query ? `?${query}` : ''}`);
  }

  getInventoryMetrics(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this.request(`/materials/metrics${query ? `?${query}` : ''}`);
  }

  getMaterial(id) {
    return this.request(`/materials/${id}`);
  }

  createMaterial(data) {
    return this.request('/materials', { method: 'POST', body: JSON.stringify(data) });
  }

  updateMaterial(id, data) {
    return this.request(`/materials/${id}`, { method: 'PUT', body: JSON.stringify(data) });
  }

  deleteMaterial(id) {
    return this.request(`/materials/${id}`, { method: 'DELETE' });
  }

  getLowStockMaterials(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this.request(`/materials/low-stock${query ? `?${query}` : ''}`);
  }

  async uploadMaterialImage(materialId, imageUri) {
    const formData = new FormData();
    if (Platform.OS === 'web') {
      const response = await fetch(imageUri);
      const blob = await response.blob();
      formData.append('image', blob, imageUri.split('/').pop() || 'upload.jpg');
    } else {
      const filename = imageUri.split('/').pop();
      const match = /\.(\w+)$/.exec(filename);
      const ext = match ? match[1] : 'jpg';
      formData.append('image', { uri: imageUri, name: filename, type: `image/${ext}` });
    }

    const url = `${API_BASE_URL}/materials/${materialId}/image`;
    return this.postForm(url, formData);
  }

  // ─── Suppliers ──────────────────────────────────────────
  getSuppliers(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this.request(`/suppliers${query ? `?${query}` : ''}`);
  }

  getSupplier(id) {
    return this.request(`/suppliers/${id}`);
  }

  createSupplier(data) {
    return this.request('/suppliers', { method: 'POST', body: JSON.stringify(data) });
  }

  updateSupplier(id, data) {
    return this.request(`/suppliers/${id}`, { method: 'PUT', body: JSON.stringify(data) });
  }

  deleteSupplier(id) {
    return this.request(`/suppliers/${id}`, { method: 'DELETE' });
  }

  linkSupplierMaterial(supplierId, data) {
    return this.request(`/suppliers/${supplierId}/materials`, { method: 'POST', body: JSON.stringify(data) });
  }

  unlinkSupplierMaterial(supplierId, materialId) {
    return this.request(`/suppliers/${supplierId}/materials/${materialId}`, { method: 'DELETE' });
  }

  // ─── Purchase Orders ───────────────────────────────────
  getPurchaseOrders(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this.request(`/purchase-orders${query ? `?${query}` : ''}`);
  }

  getPurchaseOrder(id) {
    return this.request(`/purchase-orders/${id}`);
  }

  createPurchaseOrder(data) {
    return this.request('/purchase-orders', { method: 'POST', body: JSON.stringify(data) });
  }

  updatePurchaseOrder(id, data) {
    return this.request(`/purchase-orders/${id}`, { method: 'PUT', body: JSON.stringify(data) });
  }

  receivePurchaseOrder(id, data) {
    return this.request(`/purchase-orders/${id}/receive`, { method: 'POST', body: JSON.stringify(data) });
  }

  // ─── Stock ──────────────────────────────────────────────
  // ─── Stock by variant (server/routes/stock-items.js) ────
  // params: { location_id, q, low: '1', sold_as_is: '1' }
  getStockItems(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this.request(`/stock-items${query ? `?${query}` : ''}`);
  }
  getStockVariantHistory(variantId, locationId) {
    return this.request(`/stock-items/variants/${variantId}/history?location_id=${locationId}`);
  }
  createStockItem(body) {
    return this.request('/stock-items', { method: 'POST', body: JSON.stringify(body) });
  }
  updateStockItem(materialId, body) {
    return this.request(`/stock-items/${materialId}`, { method: 'PUT', body: JSON.stringify(body) });
  }
  addStockVariant(materialId, body) {
    return this.request(`/stock-items/${materialId}/variants`, { method: 'POST', body: JSON.stringify(body) });
  }
  updateStockVariant(variantId, body) {
    return this.request(`/stock-items/variants/${variantId}`, { method: 'PUT', body: JSON.stringify(body) });
  }
  // body: { location_id, lines: [{ variant_id, packs, pack_size, price_per_pack, selling_price }] }
  recordStockArrival(body) {
    return this.request('/stock-items/arrivals', { method: 'POST', body: JSON.stringify(body) });
  }
  // body: { location_id, lines: [{ variant_id, counted }] }
  saveStockCount(body) {
    return this.request('/stock-items/counts', { method: 'POST', body: JSON.stringify(body) });
  }
  // body: { location_id, variant_id, quantity, reason }
  recordThrownAway(body) {
    return this.request('/stock-items/thrown-away', { method: 'POST', body: JSON.stringify(body) });
  }

  getStock(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this.request(`/stock${query ? `?${query}` : ''}`);
  }

  adjustStock(data) {
    return this.request('/stock/adjust', { method: 'POST', body: JSON.stringify(data) });
  }

  getStockTransactions(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this.request(`/stock/transactions${query ? `?${query}` : ''}`);
  }

  // ─── Stock Reconciliation ──────────────────────────────
  getReconciliation(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this.request(`/stock/reconcile${query ? `?${query}` : ''}`);
  }

  submitReconciliation(data) {
    return this.request('/stock/reconcile', { method: 'POST', body: JSON.stringify(data) });
  }

  // ─── Stock Transfers ───────────────────────────────────
  getStockTransfers(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this.request(`/stock/transfers${query ? `?${query}` : ''}`);
  }

  createStockTransfer(data) {
    return this.request('/stock/transfer', { method: 'POST', body: JSON.stringify(data) });
  }

  receiveStockTransfer(id) {
    return this.request(`/stock/transfers/${id}/receive`, { method: 'PUT' });
  }

  cancelStockTransfer(id) {
    return this.request(`/stock/transfers/${id}/cancel`, { method: 'PUT' });
  }

  // ─── Products ───────────────────────────────────────────
  getProducts(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this.request(`/products${query ? `?${query}` : ''}`);
  }

  getProduct(id) {
    return this.request(`/products/${id}`);
  }

  createProduct(data) {
    return this.request('/products', { method: 'POST', body: JSON.stringify(data) });
  }

  updateProduct(id, data) {
    return this.request(`/products/${id}`, { method: 'PUT', body: JSON.stringify(data) });
  }

  deleteProduct(id) {
    return this.request(`/products/${id}`, { method: 'DELETE' });
  }

  // ─── Product Materials ─────────────────────────────────
  async getProductMaterials(productId) {
    const res = await this.request(`/products/${productId}`);
    return { success: true, data: res.data?.materials || [] };
  }

  addProductMaterial(productId, data) {
    return this.request(`/products/${productId}/materials`, { method: 'POST', body: JSON.stringify(data) });
  }

  updateProductMaterial(productId, materialId, data) {
    return this.request(`/products/${productId}/materials/${materialId}`, { method: 'PUT', body: JSON.stringify(data) });
  }

  removeProductMaterial(productId, materialId) {
    return this.request(`/products/${productId}/materials/${materialId}`, { method: 'DELETE' });
  }

  // ─── Product Images ────────────────────────────────────
  async uploadProductImage(productId, imageUri, isPrimary = false) {
    const formData = new FormData();
    if (Platform.OS === 'web') {
      const response = await fetch(imageUri);
      const blob = await response.blob();
      formData.append('image', blob, imageUri.split('/').pop() || 'upload.jpg');
    } else {
      const filename = imageUri.split('/').pop();
      const match = /\.(\w+)$/.exec(filename);
      const ext = match ? match[1] : 'jpg';
      formData.append('image', { uri: imageUri, name: filename, type: `image/${ext}` });
    }
    if (isPrimary) formData.append('is_primary', '1');

    const url = `${API_BASE_URL}/products/${productId}/images`;
    return this.postForm(url, formData);
  }

  async uploadGenericImage(formData) {
    return this.postForm(`${API_BASE_URL}/upload`, formData);
  }

  deleteProductImage(productId, imageId) {
    return this.request(`/products/${productId}/images/${imageId}`, { method: 'DELETE' });
  }

  // ─── Product QR ─────────────────────────────────────────
  getLabels(productIds, variantIds = []) {
    return this.request('/products/labels', { method: 'POST', body: JSON.stringify({ product_ids: productIds, variant_ids: variantIds }) });
  }

  getProductQR(productId, size = 300) {
    return this.request(`/products/${productId}/qr?size=${size}`);
  }

  // locationId (optional): lets the server say whether a one-off tag is already sold here.
  // purpose 'lookup' (Inventory scan): owner/manager may open a switched-off product.
  scanProductQR(payload, locationId, purpose) {
    // This app can sell stock kinds, so it asks for them (stock PR 3)
    const body = { payload, accept_variants: true };
    if (locationId) body.location_id = locationId;
    if (purpose) body.purpose = purpose;
    return this.request('/products/scan', { method: 'POST', body: JSON.stringify(body) });
  }

  setProductOptions(productId, options) {
    return this.request(`/products/${productId}/options`, { method: 'PUT', body: JSON.stringify({ options }) });
  }

  markProductOneOff(productId) {
    return this.request(`/products/${productId}/one-off`, { method: 'PUT', body: JSON.stringify({}) });
  }

  // ═══════════════════════════════════════════════════════════
  // Phase 4 — POS & Sales
  // ═══════════════════════════════════════════════════════════

  // ─── Sales ──────────────────────────────────────────────
  getSales(params = {}) {
      const query = new URLSearchParams(params).toString();
    return this.request(`/sales${query ? `?${query}` : ''}`);
  }

  getSale(id) {
    return this.request(`/sales/${id}`);
  }

  // What the printed bill shows (server/utils/invoice-view.js)
  getSaleInvoice(id) {
    return this.request(`/sales/${id}/invoice`);
  }

  // Gives a sale its bill number. body: { buyer_name, buyer_legal_name, buyer_gstin, buyer_address }
  generateBill(saleId, body = {}) {
    return this.request(`/sales/${saleId}/bill`, { method: 'POST', body: JSON.stringify(body) });
  }

  // ─── Spare bills (owner only, server/routes/bill-spares.js) ──
  getBillSpares(params = {}) {
    const q = new URLSearchParams(params).toString();
    return this.request(`/bill-spares${q ? `?${q}` : ''}`);
  }

  getBillSpareSummary() {
    return this.request('/bill-spares/summary');
  }

  getBillLocks() {
    return this.request('/bill-spares/locks');
  }

  // body: { location_id | null, month: 'YYYY-MM', confirm? }
  lockBillMonth(body) {
    return this.request('/bill-spares/locks', { method: 'POST', body: JSON.stringify(body) });
  }

  unlockBillMonth(lockId) {
    return this.request(`/bill-spares/locks/${lockId}`, { method: 'DELETE' });
  }

  // ─── Accounting (owner only, server/routes/accounting.js) ──
  // params: { from, to, location_id? } (utils/accountingRules.js accountingQuery)
  accountingQueryString(params = {}) {
    const { from, to, location_id: locationId, ...rest } = params || {};
    const all = { ...accountingQuery({ from, to }, locationId), ...rest };
    const clean = {};
    Object.keys(all).forEach((k) => {
      const v = all[k];
      if (v !== undefined && v !== null && v !== '') clean[k] = String(v);
    });
    const q = new URLSearchParams(clean).toString();
    return q ? `?${q}` : '';
  }

  getAccountingSummary(params = {}) {
    return this.request(`/accounting/summary${this.accountingQueryString(params)}`);
  }

  // params also take q and kind
  getAccountingNumbers(params = {}) {
    return this.request(`/accounting/numbers${this.accountingQueryString(params)}`);
  }

  // params also take offset and limit (max 500)
  getAccountingBills(params = {}) {
    return this.request(`/accounting/bills${this.accountingQueryString(params)}`);
  }

  // The workbook's full URL. No token in it: the download adds the header.
  accountingExportUrl(params = {}) {
    return `${API_BASE_URL}/accounting/export.xlsx${this.accountingQueryString(params)}`;
  }

  // The Accounting downloads (utils/accountingFiles.js) send the token as a
  // header themselves: the file is saved by the browser or the file system,
  // not read through request().
  getAuthToken() {
    return this.token;
  }

  getSpareCandidates(spareId, q = '') {
    return this.request(`/bill-spares/${spareId}/candidates${q ? `?q=${encodeURIComponent(q)}` : ''}`);
  }

  // body: { sale_id, buyer_name, buyer_legal_name, buyer_gstin, buyer_address }
  linkSpare(spareId, body) {
    return this.request(`/bill-spares/${spareId}/link`, { method: 'POST', body: JSON.stringify(body) });
  }

  unlinkSpare(spareId) {
    return this.request(`/bill-spares/${spareId}/unlink`, { method: 'POST', body: JSON.stringify({}) });
  }

  markSpareNotUsed(spareId, note = '') {
    return this.request(`/bill-spares/${spareId}/not-used`, { method: 'POST', body: JSON.stringify({ note }) });
  }

  getSpareTopups(spareId) {
    return this.request(`/bill-spares/${spareId}/topups`);
  }

  // body: see utils/spareRules.js handBillBody. editing = PUT (change it)
  saveHandBill(spareId, body, editing = false) {
    return this.request(`/bill-spares/${spareId}/hand-bill`, { method: editing ? 'PUT' : 'POST', body: JSON.stringify(body) });
  }

  getCreditNote(id) {
    return this.request(`/sales/${id}/credit-note`);
  }

  getSaleAuditLogs(id) {
    return this.request(`/sales/${id}/audit-logs`);
  }

  async uploadSaleAttachment(saleId, fileUri, type, durationSeconds, saleItemId) {
    const formData = new FormData();
    if (Platform.OS === 'web') {
      const response = await fetch(fileUri);
      const blob = await response.blob();
      formData.append('file', blob, fileUri.split('/').pop() || `attachment.${type === 'voice_note' ? 'webm' : 'jpg'}`);
    } else {
      const filename = fileUri.split('/').pop();
      const match = /\.(\w+)$/.exec(filename);
      const ext = match ? match[1] : (type === 'voice_note' ? 'm4a' : 'jpg');
      const mimeType = type === 'voice_note' ? `audio/${ext}` : `image/${ext}`;
      formData.append('file', { uri: fileUri, name: filename, type: mimeType });
    }
    formData.append('type', type);
    // Truthy check would drop a legitimate 0 (stopped almost immediately after tapping record).
    if (durationSeconds !== undefined && durationSeconds !== null) formData.append('duration_seconds', String(durationSeconds));
    // Optional: scope this attachment to one line item instead of the whole order.
    if (saleItemId) formData.append('sale_item_id', String(saleItemId));

    const url = `${API_BASE_URL}/sales/${saleId}/attachments`;
    return this.postForm(url, formData);
  }

  // Checkout drafts: store a voice note before any sale exists. Returns { data: { url, duration_seconds } }.
  async uploadDraftVoiceNote(fileUri, durationSeconds) {
    const formData = new FormData();
    if (Platform.OS === 'web') {
      const response = await fetch(fileUri);
      const blob = await response.blob();
      formData.append('file', blob, fileUri.split('/').pop() || 'attachment.webm');
    } else {
      const filename = fileUri.split('/').pop();
      const match = /\.(\w+)$/.exec(filename);
      const ext = match ? match[1] : 'm4a';
      formData.append('file', { uri: fileUri, name: filename, type: `audio/${ext}` });
    }
    formData.append('type', 'voice_note');
    if (durationSeconds !== undefined && durationSeconds !== null) formData.append('duration_seconds', String(durationSeconds));
    return this.request('/sales/attachments/draft-upload', { method: 'POST', body: formData });
  }

  // Attach a voice note already stored by uploadDraftVoiceNote to a real sale.
  attachFromUrl(saleId, fileUrl, durationSeconds, saleItemId) {
    const body = { type: 'voice_note', file_url: fileUrl, duration_seconds: durationSeconds };
    if (saleItemId) body.sale_item_id = saleItemId;
    return this.request(`/sales/${saleId}/attachments/from-url`, { method: 'POST', body: JSON.stringify(body) });
  }

  getSaleAttachments(saleId) {
    return this.request(`/sales/${saleId}/attachments`);
  }

  updateSale(id, data) {
    return this.request(`/sales/${id}`, { method: 'PUT', body: JSON.stringify(data) });
  }

  getTodaySummary(locationId) {
    return this.request(`/sales/today-summary${locationId ? `?location_id=${locationId}` : ''}`);
  }

  customerLookup(phone) {
    return this.request(`/sales/customer-lookup?phone=${encodeURIComponent(phone)}`);
  }

  createSale(data) {
    return this.request('/sales', { method: 'POST', body: JSON.stringify(data) });
  }

  // A1: counter person's code + PIN OKs a helper's discount before payment
  helperDiscountOk(data) {
    return this.request('/sales/helper-discount-ok', { method: 'POST', body: JSON.stringify(data) });
  }

  undoQuickSale(saleId) {
    return this.request(`/quick-sale/${saleId}/undo`, { method: 'POST' });
  }

  // Helper's own sales today at one shop (count, cash/UPI totals, can_undo per sale)
  getMySales(locationId) {
    return this.request(`/quick-sale/my-sales?location_id=${encodeURIComponent(locationId)}`);
  }

  // ─── Helper cash bags (bag mode) ─────────────────────────
  // Masked list; includeIdle adds `helpers` (everyone who can take a float)
  getHelperBags(locationId, { includeIdle = false } = {}) {
    return this.request(`/helper-cash/bags?location_id=${encodeURIComponent(locationId)}${includeIdle ? '&include_idle=1' : ''}`);
  }

  // Exact figures for one bag (audited on the server)
  revealHelperBag(staffId, locationId) {
    return this.request(`/helper-cash/bags/${staffId}/reveal`, { method: 'POST', body: JSON.stringify({ location_id: locationId }) });
  }

  giveHelperFloat({ staff_id, location_id, amount, request_id }) {
    return this.request('/helper-cash/float', { method: 'POST', body: JSON.stringify({ staff_id, location_id, amount, request_id }) });
  }

  // preview must be a real boolean (server refuses anything else)
  helperHandover({ staff_id, location_id, counted_amount, is_final, preview, request_id }) {
    return this.request('/helper-cash/handover', {
      method: 'POST',
      body: JSON.stringify({ staff_id, location_id, counted_amount, is_final: is_final === true, preview: preview === true, request_id }),
    });
  }

  getQuickRoll(locationId) {
    return this.request(`/quick-sale/roll?location_id=${encodeURIComponent(locationId)}`);
  }

  getQuickTiles(locationId) {
    return this.request(`/quick-sale/tiles?location_id=${encodeURIComponent(locationId)}`);
  }

  previewRegisterClose({ location_id, actual_cash }) {
    return this.request('/sales/register/close', { method: 'PUT', body: JSON.stringify({ location_id, actual_cash, preview: true }) });
  }

  getSaleDrafts(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this.request(`/sales/drafts${query ? `?${query}` : ''}`);
  }

  getSaleDraft(id) {
    return this.request(`/sales/drafts/${id}`);
  }

  saveSaleDraft(data) {
    return this.request('/sales/drafts', { method: 'POST', body: JSON.stringify(data) });
  }

  deleteSaleDraft(id) {
    return this.request(`/sales/drafts/${id}`, { method: 'DELETE' });
  }

  addPaymentToSale(saleId, data) {
    return this.request(`/sales/${saleId}/payments`, { method: 'POST', body: JSON.stringify(data) });
  }

  cancelSale(saleId) {
    return this.request(`/sales/${saleId}/cancel`, { method: 'PUT' });
  }

  resolveSaleBalance(saleId, actionData) {
    return this.request(`/sales/${saleId}/resolve-balance`, { method: 'POST', body: JSON.stringify(actionData) });
  }

  updateOrderStatus(saleId, status) {
    if (status === 'cancelled') {
      return this.cancelSale(saleId);
    }
    return this.request(`/sales/${saleId}/status`, { method: 'PUT', body: JSON.stringify({ status }) });
  }

  // Generic dispatcher for a sale's computed `display_stage.nextAction`
  // (server/utils/order-stage.js) — one-tap kanban/dashboard quick actions.
  // Shared by OrderKanbanBoard (owner/manager dashboard) and reused wherever
  // else `nextAction` is rendered, so the endpoint/method/body it carries
  // never needs re-deriving client-side.
  //
  // `extraBody` (optional) is merged over the action's own body, for the one
  // case where the caller knows something the server-computed action cannot:
  // who is going to do the work. Today that is only `{ assigned_to }` on the
  // Start Preparing action (Task 15) — and PUT /sales/:id/status acts on
  // `assigned_to` ONLY when the status being set is 'preparing', so attaching
  // it to any other action is a silent no-op (200, nothing assigned). Gate on
  // `nextAction.body?.status === 'preparing'` before passing it. Never pass an
  // empty string: the route parseInt()s any non-null value, so '' becomes NaN
  // and 400s. Omit the key entirely when nobody was chosen.
  advanceOrder(nextAction, extraBody) {
    return this.request(nextAction.endpoint, {
      method: nextAction.method,
      body: JSON.stringify({ ...(nextAction.body || {}), ...(extraBody || {}) }),
    });
  }

  fulfillFromStock(saleId, saleItemId) {
    return this.request(`/sales/${saleId}/fulfill-from-stock`, { method: 'POST', body: JSON.stringify({ sale_item_id: saleItemId }) });
  }

  convertOrderType(saleId, data) {
    return this.request(`/sales/${saleId}/convert-type`, { method: 'PUT', body: JSON.stringify(data) });
  }

  createCustomItem(data) {
    return this.request('/sales/custom-item', { method: 'POST', body: JSON.stringify(data) });
  }

  getProductionQueue(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this.request(`/sales/production-queue${query ? `?${query}` : ''}`);
  }

  // ─── Refunds ────────────────────────────────────────────
  refundSale(saleId, data) {
    return this.request(`/sales/${saleId}/refund`, { method: 'POST', body: JSON.stringify(data) });
  }

  // ─── Cash Register ─────────────────────────────────────
  getRegisterStatus(locationId) {
    return this.request(`/sales/register/status?location_id=${locationId}`);
  }

  openRegister(data) {
    return this.request('/sales/register/open', { method: 'POST', body: JSON.stringify(data) });
  }

  closeRegister(data) {
    return this.request('/sales/register/close', { method: 'PUT', body: JSON.stringify(data) });
  }

  getRegisterHistory(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this.request(`/sales/register/history${query ? `?${query}` : ''}`);
  }

  getRegisterSessions(params = {}) {
    const q = new URLSearchParams(params).toString();
    return this.request(`/sales/register/sessions${q ? `?${q}` : ''}`);
  }

  // ─── Expenses ───────────────────────────────────────────
  getExpenses(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this.request(`/expenses${query ? `?${query}` : ''}`);
  }

  createExpense(data) {
    return this.request('/expenses', { method: 'POST', body: JSON.stringify(data) });
  }

  updateExpense(id, data) {
    return this.request(`/expenses/${id}`, { method: 'PUT', body: JSON.stringify(data) });
  }

  deleteExpense(id) {
    return this.request(`/expenses/${id}`, { method: 'DELETE' });
  }

  // Owner only: an old Cash/UPI expense was really a salary advance.
  // preview: true checks it and lists salary paid since, without saving.
  markExpenseSalaryAdvance(id, { employee_id, preview } = {}) {
    const body = { employee_id };
    if (preview) body.preview = true;
    return this.request(`/expenses/${id}/salary-advance`, { method: 'POST', body: JSON.stringify(body) });
  }

  getExpenseSummary(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this.request(`/expenses/summary${query ? `?${query}` : ''}`);
  }

  // ─── Expense Book ───────────────────────────────────────
  _expenseQuery(params = {}) {
    const q = new URLSearchParams();
    Object.keys(params || {}).forEach((k) => {
      const v = params[k];
      if (v !== undefined && v !== null && v !== '') q.append(k, String(v));
    });
    const s = q.toString();
    return s ? `?${s}` : '';
  }

  getExpenseSuggestions(params = {}) {
    return this.request(`/expenses/suggest${this._expenseQuery(params)}`);
  }

  getExpensePeople(locationId) {
    return this.request(`/expenses/people${this._expenseQuery({ location_id: locationId })}`);
  }

  getExpenseSummaryByItem(params = {}) {
    return this.request(`/expenses/summary-by-item${this._expenseQuery(params)}`);
  }

  getExpenseItemHistory(id, params = {}) {
    return this.request(`/expenses/items/${id}/history${this._expenseQuery(params)}`);
  }

  getExpenseItems(params = {}) {
    return this.request(`/expenses/items${this._expenseQuery(params)}`);
  }

  updateExpenseItem(id, data) {
    return this.request(`/expenses/items/${id}`, { method: 'PUT', body: JSON.stringify(data) });
  }

  setExpenseItemPins(ids) {
    return this.request('/expenses/items/pins', { method: 'PUT', body: JSON.stringify({ ids }) });
  }

  mergeExpenseItem(id, intoId) {
    return this.request(`/expenses/items/${id}/merge`, { method: 'POST', body: JSON.stringify({ into_id: intoId }) });
  }

  // "Separate again": undo this item's last merge.
  unmergeExpenseItem(id) {
    return this.request(`/expenses/items/${id}/unmerge`, { method: 'POST', body: JSON.stringify({}) });
  }

  undoAssignExpenseItems(assignments) {
    return this.request('/expenses/assign-items/undo', { method: 'POST', body: JSON.stringify({ assignments }) });
  }

  getSortedEarlierExpenses(params = {}) {
    return this.request(`/expenses/sorted-earlier${this._expenseQuery(params)}`);
  }

  getUnsortedExpenses(params = {}) {
    return this.request(`/expenses/unsorted${this._expenseQuery(params)}`);
  }

  assignExpenseItems(assignments) {
    return this.request('/expenses/assign-items', { method: 'POST', body: JSON.stringify({ assignments }) });
  }

  // ─── Customers ──────────────────────────────────────────
  getCustomers(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this.request(`/customers${query ? `?${query}` : ''}`);
  }

  getCustomer(id) {
    return this.request(`/customers/${id}`);
  }

  createCustomer(data) {
    return this.request('/customers', { method: 'POST', body: JSON.stringify(data) });
  }

  updateCustomer(id, data) {
    return this.request(`/customers/${id}`, { method: 'PUT', body: JSON.stringify(data) });
  }

  customerLookupEnhanced(phone) {
    return this.request(`/customers/lookup?phone=${encodeURIComponent(phone)}`);
  }

  // ─── Customer history: old slips, imports, review, reminders ───
  createSlip(body) {
    return this.request('/customer-history/slips', { method: 'POST', body: JSON.stringify(body) });
  }
  updateSlip(id, body) {
    return this.request(`/customer-history/slips/${id}`, { method: 'PUT', body: JSON.stringify(body) });
  }
  getSlip(id) {
    return this.request(`/customer-history/slips/${id}`);
  }
  deleteSlip(id) {
    return this.request(`/customer-history/slips/${id}`, { method: 'DELETE' });
  }
  checkSlipDuplicate(params = {}) {
    const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v != null && v !== '')).toString();
    return this.request(`/customer-history/slips/check-duplicate${qs ? `?${qs}` : ''}`);
  }

  // file: a web File. Sent as multipart field "file".
  async uploadSlipImport(file) {
    const formData = new FormData();
    formData.append('file', file);
    return this.postForm(`${API_BASE_URL}/customer-history/imports`, formData);
  }
  checkSlipImport(id, body) {
    return this.request(`/customer-history/imports/${id}/check`, { method: 'POST', body: JSON.stringify(body) });
  }
  commitSlipImport(id) {
    return this.request(`/customer-history/imports/${id}/commit`, { method: 'POST', body: JSON.stringify({}) });
  }
  listSlipImports() {
    return this.request('/customer-history/imports');
  }
  undoSlipImport(id) {
    return this.request(`/customer-history/imports/${id}/undo`, { method: 'POST', body: JSON.stringify({}) });
  }

  getSlipReview() {
    return this.request('/customer-history/review');
  }
  phoneMatch(phone) {
    return this.request(`/customer-history/phone-match?phone=${encodeURIComponent(phone)}`);
  }
  getSlipReviewCount() {
    return this.request('/customer-history/review/count');
  }
  resolveSlip(id, party, choice) {
    return this.request(`/customer-history/slips/${id}/resolve`, { method: 'POST', body: JSON.stringify({ party, choice }) });
  }
  linkSlip(id, customerId) {
    return this.request(`/customer-history/slips/${id}/link`, { method: 'POST', body: JSON.stringify({ customer_id: customerId }) });
  }
  setCustomerMainName(id, name) {
    return this.request(`/customer-history/customer/${id}/main-name`, { method: 'PUT', body: JSON.stringify({ name }) });
  }
  setCustomerSharedPhone(id, shared) {
    return this.request(`/customer-history/customer/${id}/shared-phone`, { method: 'PUT', body: JSON.stringify({ shared: !!shared }) });
  }

  getReminders(days = 7) {
    return this.request(`/customer-history/reminders?days=${days === 30 ? 30 : 7}`);
  }
  reminderAction(key, year, action) {
    return this.request('/customer-history/reminders/action', { method: 'POST', body: JSON.stringify({ reminder_key: key, year, action }) });
  }
  getQuietCustomers() {
    return this.request('/customer-history/quiet');
  }
  quietAction(customerId, action) {
    return this.request(`/customer-history/quiet/${customerId}/action`, { method: 'POST', body: JSON.stringify({ action }) });
  }

  getCustomerHistory(id) {
    return this.request(`/customer-history/customer/${id}`);
  }
  getUnlinkedSlips(search) {
    return this.request(`/customer-history/unlinked?search=${encodeURIComponent(search || '')}`);
  }
  // Not getCustomerInsights: that name is taken by the older Reports screen.
  getHistoryInsights() {
    return this.request('/customer-history/insights');
  }

  customerSearch(query) {
    return this.request(`/customers/search?q=${encodeURIComponent(query)}`);
  }

  getCustomerAddresses(customerId) {
    return this.request(`/customers/${customerId}/addresses`);
  }

  getUpcomingDates(days = 30) {
    return this.request(`/customers/upcoming-dates?days=${days}`);
  }

  getCustomerOrders(id, params = {}) {
    const query = new URLSearchParams(params).toString();
    return this.request(`/customers/${id}/orders${query ? `?${query}` : ''}`);
  }

  getOrderRequestLink(customerId) {
    return this.request(`/customers/${customerId}/order-request-link`, { method: 'POST' });
  }

  getOrderRequests(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this.request(`/order-requests${query ? `?${query}` : ''}`);
  }

  getOpenOrderLink() {
    return this.request('/order-requests/open-link');
  }

  resolveOrderRequestCustomer(id) {
    return this.request(`/order-requests/${id}/resolve-customer`, { method: 'POST' });
  }

  declineOrderRequest(id, reason) {
    return this.request(`/order-requests/${id}/decline`, { method: 'PUT', body: JSON.stringify({ reason }) });
  }

  // ─── Paste WhatsApp order ───────────────────────────────
  // Vendors (owner only): shops or people who pass orders to us.
  getVendors() {
    return this.request('/vendors');
  }

  createVendor(data) {
    return this.request('/vendors', { method: 'POST', body: JSON.stringify(data) });
  }

  updateVendor(id, data) {
    return this.request(`/vendors/${id}`, { method: 'PUT', body: JSON.stringify(data) });
  }

  // Owner's order book (owner only). params: { tab: unpaid|check|paid, from, to, q }
  getOwnerBook(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this.request(`/owner-book${query ? `?${query}` : ''}`);
  }

  // params: one of vendor_id | vendor_name | customer_id, plus from, to
  getOwnerBookStatement(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this.request(`/owner-book/statement${query ? `?${query}` : ''}`);
  }

  // -> { marked, amount, skipped }. paidOn: YYYY-MM-DD (optional, today when left out)
  ownerBookMarkPaid(saleIds, paidOn) {
    const body = { sale_ids: saleIds };
    if (paidOn) body.paid_on = paidOn;
    return this.request('/owner-book/mark-paid', { method: 'POST', body: JSON.stringify(body) });
  }

  // Deletes one OWNER-BOOK payment. -> { sale_id, payment_status, left }
  undoOwnerBookPayment(paymentId) {
    return this.request(`/owner-book/payments/${paymentId}`, { method: 'DELETE' });
  }

  // action: 'confirm' (records the payment) | 'reject' (clears the claim)
  ownerBookClaim(saleId, action) {
    return this.request(`/owner-book/${saleId}/claim`, { method: 'POST', body: JSON.stringify({ action }) });
  }

  // Learned words: staff read them; owner and managers change them. body: { phrase, meaning }
  getPasteWords() {
    return this.request('/paste-words');
  }

  addPasteWord(data) {
    return this.request('/paste-words', { method: 'POST', body: JSON.stringify(data) });
  }

  updatePasteWord(id, data) {
    return this.request(`/paste-words/${id}`, { method: 'PUT', body: JSON.stringify(data) });
  }

  deletePasteWord(id) {
    return this.request(`/paste-words/${id}`, { method: 'DELETE' });
  }

  // Addresses
  addCustomerAddress(customerId, data) {
    return this.request(`/customers/${customerId}/addresses`, { method: 'POST', body: JSON.stringify(data) });
  }

  updateCustomerAddress(customerId, addressId, data) {
    return this.request(`/customers/${customerId}/addresses/${addressId}`, { method: 'PUT', body: JSON.stringify(data) });
  }

  deleteCustomerAddress(customerId, addressId) {
    return this.request(`/customers/${customerId}/addresses/${addressId}`, { method: 'DELETE' });
  }

  // Credit payments
  getCustomerCredits(customerId) {
    return this.request(`/customers/${customerId}/credits`);
  }

  addCreditPayment(customerId, data) {
    return this.request(`/customers/${customerId}/credits`, { method: 'POST', body: JSON.stringify(data) });
  }

  addPreviousDue(customerId, data) {
    return this.request(`/customers/${customerId}/add-due`, { method: 'POST', body: JSON.stringify(data) });
  }

  // Special dates
  addSpecialDate(customerId, data) {
    return this.request(`/customers/${customerId}/special-dates`, { method: 'POST', body: JSON.stringify(data) });
  }

  deleteSpecialDate(customerId, dateId) {
    return this.request(`/customers/${customerId}/special-dates/${dateId}`, { method: 'DELETE' });
  }

  // ─── Production ───────────────────────────────────────────
  produceProduct(data) {
    return this.request('/production/produce', { method: 'POST', body: JSON.stringify(data) });
  }

  customProduceProduct(data) {
    return this.request('/production/produce/custom', { method: 'POST', body: JSON.stringify(data) });
  }

  getProductStock(params = {}) {
    const q = new URLSearchParams(params).toString();
    return this.request(`/production/product-stock${q ? `?${q}` : ''}`);
  }

  adjustProductStock(data) {
    return this.request('/production/product-stock/adjust', { method: 'POST', body: JSON.stringify(data) });
  }

  getProductionTasks(params = {}) {
    const q = new URLSearchParams(params).toString();
    return this.request(`/production/tasks${q ? `?${q}` : ''}`);
  }

  getMyTasks() {
    return this.request('/production/my-tasks');
  }

  assignTask(taskId, data) {
    return this.request(`/production/tasks/${taskId}/assign`, { method: 'PUT', body: JSON.stringify(data) });
  }

  pickTask(taskId) {
    return this.request(`/production/tasks/${taskId}/pick`, { method: 'PUT' });
  }

  startTask(taskId) {
    return this.request(`/production/tasks/${taskId}/start`, { method: 'PUT' });
  }

  completeTask(taskId) {
    return this.request(`/production/tasks/${taskId}/complete`, { method: 'PUT' });
  }

  getProductionStats(params = {}) {
    const q = new URLSearchParams(params).toString();
    return this.request(`/production/stats${q ? `?${q}` : ''}`);
  }

  getMaterialAlerts(params = {}) {
    const q = new URLSearchParams(params).toString();
    return this.request(`/production/material-alerts${q ? `?${q}` : ''}`);
  }

  getDashboardSummary(params = {}) {
    const q = new URLSearchParams(params).toString();
    return this.request(`/production/dashboard-summary${q ? `?${q}` : ''}`);
  }

  getProductionLogs(params = {}) {
    const q = new URLSearchParams(params).toString();
    return this.request(`/production/logs${q ? `?${q}` : ''}`);
  }

  // ─── Recurring Orders ──────────────────────────────────────
  getRecurringOrders(params = {}) {
    const q = new URLSearchParams(params).toString();
    return this.request(`/recurring-orders${q ? `?${q}` : ''}`);
  }

  getRecurringOrder(id) {
    return this.request(`/recurring-orders/${id}`);
  }

  createRecurringOrder(data) {
    return this.request('/recurring-orders', { method: 'POST', body: JSON.stringify(data) });
  }

  updateRecurringOrder(id, data) {
    return this.request(`/recurring-orders/${id}`, { method: 'PUT', body: JSON.stringify(data) });
  }

  deleteRecurringOrder(id) {
    return this.request(`/recurring-orders/${id}`, { method: 'DELETE' });
  }

  // ─── Deliveries ───────────────────────────────────────────
  getDeliveries(params = {}) {
    const q = new URLSearchParams(params).toString();
    return this.request(`/deliveries${q ? `?${q}` : ''}`);
  }

  getAtRiskOrders(params = {}) {
    const q = new URLSearchParams(params).toString();
    return this.request(`/deliveries/at-risk${q ? `?${q}` : ''}`);
  }

  getDeliveryPartners(locationId) {
    return this.request(`/deliveries/partners${locationId ? `?location_id=${locationId}` : ''}`);
  }

  // Everyone PUT /production/tasks/:id/assign will accept as the target of a
  // production task: owner, manager, employee, counter_staff, florist_staff.
  //
  // READ THIS BEFORE USING IT — the server does NOT pre-filter, and that is
  // deliberate. Two screens call this and they want different subsets, so the
  // endpoint keeps one honest meaning ("who may hold a production task",
  // a fact about the assign route) and returns `role` on every row so each
  // caller narrows to what belongs on ITS screen. A third caller must do the
  // same rather than assume this list is already the right one:
  //   DashboardScreen  -> PREP_ROLES             (employee, florist_staff)
  //   SaleDetailScreen -> ASSIGNABLE_STAFF_ROLES (+ counter_staff)
  // Both live in constants/orderDisplay.js. Pushing either subset into the
  // server would put one screen's editorial choice into a shared contract and
  // break the other, which is why there is no ?prep_only= parameter.
  //
  // NOT getStaffRoster() — that one is the unauthenticated lock-screen list and
  // only shows people who have an employee code, which excludes every one of
  // this shop's `employee`-role prep staff (measured, Task 17).
  getAssignableStaff(locationId) {
    return this.request(`/production/assignable-staff${locationId ? `?location_id=${locationId}` : ''}`);
  }

  // ─── Delivery Routes ────────────────────────────────────
  getDeliveryRoutes(locationId) {
    return this.request(`/delivery-routes${locationId ? `?location_id=${locationId}` : ''}`);
  }

  createOrFindDeliveryRoute(name, locationId) {
    return this.request('/delivery-routes', { method: 'POST', body: JSON.stringify({ name, location_id: locationId }) });
  }

  getDelivery(id) {
    return this.request(`/deliveries/${id}`);
  }

  assignDelivery(deliveryId, data) {
    return this.request(`/deliveries/${deliveryId}/assign`, { method: 'PUT', body: JSON.stringify(data) });
  }

  batchAssignDeliveries(data) {
    return this.request('/deliveries/batch-assign', { method: 'POST', body: JSON.stringify(data) });
  }

  assignDeliveryRoute(deliveryId, data) {
    return this.request(`/deliveries/${deliveryId}/route`, { method: 'PUT', body: JSON.stringify(data) });
  }

  batchAssignRoute(data) {
    return this.request('/deliveries/batch-assign-route', { method: 'POST', body: JSON.stringify(data) });
  }

  pickupDelivery(deliveryId) {
    return this.request(`/deliveries/${deliveryId}/pickup`, { method: 'PUT' });
  }

  markInTransit(deliveryId) {
    return this.request(`/deliveries/${deliveryId}/in-transit`, { method: 'PUT' });
  }

  deliverOrder(deliveryId, data) {
    return this.request(`/deliveries/${deliveryId}/deliver`, { method: 'PUT', body: JSON.stringify(data) });
  }

  failDelivery(deliveryId, data) {
    return this.request(`/deliveries/${deliveryId}/fail`, { method: 'PUT', body: JSON.stringify(data) });
  }

  reattemptDelivery(deliveryId) {
    return this.request(`/deliveries/${deliveryId}/reattempt`, { method: 'PUT' });
  }

  cancelDelivery(deliveryId, data = {}) {
    return this.request(`/deliveries/${deliveryId}/cancel`, { method: 'PUT', body: JSON.stringify(data) });
  }

  convertDeliveryPayment(deliveryId, data) {
    return this.request(`/deliveries/${deliveryId}/convert-payment`, { method: 'POST', body: JSON.stringify(data) });
  }

  uploadDeliveryProof(deliveryId, formData) {
    return this.request(`/deliveries/${deliveryId}/proof`, {
      method: 'POST',
      body: formData,
      headers: {}, // Let browser set Content-Type for FormData
    });
  }

  getDeliveryChecklist(deliveryId) {
    return this.request(`/deliveries/${deliveryId}/checklist`);
  }

  toggleDeliveryChecklistItem(deliveryId, saleItemId, checked) {
    return this.request(`/deliveries/${deliveryId}/checklist/${saleItemId}`, {
      method: 'PUT',
      body: JSON.stringify({ checked }),
    });
  }

  getPickupChecks(saleId) {
    return this.request(`/sales/${saleId}/pickup-checks`);
  }

  togglePickupCheck(saleId, saleItemId, checked) {
    return this.request(`/sales/${saleId}/pickup-checks/${saleItemId}`, {
      method: 'PUT',
      body: JSON.stringify({ checked }),
    });
  }

  // ─── Public slip page (no auth) ────────────────────────────
  getSlipPage(token) {
    return this.request(`/slip/${token}`);
  }

  toggleSlipCheck(token, saleItemId, checked) {
    return this.request(`/slip/${token}/check/${saleItemId}`, {
      method: 'PUT',
      body: JSON.stringify({ checked }),
    });
  }

  // Generic Media Upload
  async uploadGenericMedia(imageUri) {
    const formData = new FormData();
    if (Platform.OS === 'web') {
      const response = await fetch(imageUri);
      const blob = await response.blob();
      formData.append('image', blob, imageUri.split('/').pop() || 'upload.jpg');
    } else {
      const filename = imageUri.split('/').pop();
      const match = /\.(\w+)$/.exec(filename);
      const type = match ? `image/${match[1]}` : 'image/jpeg';
      formData.append('image', { uri: imageUri, name: filename, type });
    }

    return this.request(`/upload`, {
      method: 'POST',
      body: formData,
      headers: {}, // Let browser set Content-Type automatically
    });
  }

  // ─── COD Settlements ─────────────────────────────────────
  getUnsettledDeliveries(params = {}) {
    const q = new URLSearchParams(params).toString();
    return this.request(`/deliveries/settlements/unsettled${q ? `?${q}` : ''}`);
  }

  getSettlements(params = {}) {
    const q = new URLSearchParams(params).toString();
    return this.request(`/deliveries/settlements${q ? `?${q}` : ''}`);
  }

  // createSettlement/verifySettlement (the old two-step create-then-verify
  // pair) were removed 2026-09-01 — nothing called them, settleNow below
  // is the only settlement-creation path this app actually uses.
  settleNow(data) {
    // Single-step: create + verify settlement atomically, credits full amount to register immediately.
    // data: { delivery_partner_id, delivery_ids? (omit to settle all), location_id?, notes? }
    return this.request('/deliveries/settlements/settle-now', { method: 'POST', body: JSON.stringify(data) });
  }

  getPendingCodSummary(locationId) {
    // Returns total unsettled COD grouped by partner for a location (for register/dashboard banners)
    const q = locationId ? `?location_id=${locationId}` : '';
    return this.request(`/deliveries/settlements/pending-summary${q}`);
  }


  // ─── Pickup Orders ───────────────────────────────────────
  markPickupReady(saleId) {
    return this.request(`/deliveries/pickup/${saleId}/ready`, { method: 'PUT' });
  }

  markPickedUp(saleId, paymentData) {
    return this.request(`/deliveries/pickup/${saleId}/picked-up`, {
      method: 'PUT',
      body: paymentData || undefined,
    });
  }

  // ─── Customer Orders & Dues ───────────────────────────────
  getMyOrders() {
    return this.request('/deliveries/customer/orders');
  }

  getCustomerDues(params = {}) {
    const q = new URLSearchParams(params).toString();
    return this.request(`/deliveries/customer/dues${q ? `?${q}` : ''}`);
  }

  // ─── Customer Order Placement ─────────────────────────────
  placeCustomerOrder(data) {
    return this.request('/sales/customer-order', { method: 'POST', body: JSON.stringify(data) });
  }

  // ─── Public order tracking (no auth) ──────────────────────
  getTrackingInfo(token) {
    return this.request(`/track/${token}`);
  }

  // ─── Public price page (no auth, never sends the staff token) ──
  getPublicPrice(code) {
    return this.request(`/price/${encodeURIComponent(code)}`, { noAuth: true });
  }

  // ─── Public order request (no auth) ────────────────────────
  getOrderRequestPage(token) {
    return this.request(`/order-request/${token}`);
  }

  getOpenOrderRequestPage() {
    return this.request('/order-request/open');
  }

  submitOpenOrderRequest(payload) {
    return this.request('/order-request/open', { method: 'POST', body: JSON.stringify(payload) });
  }

  getOrderRequestStatus(statusToken) {
    return this.request(`/order-request/status/${statusToken}`);
  }

  submitOrderRequest(token, payload) {
    return this.request(`/order-request/${token}`, { method: 'POST', body: JSON.stringify(payload) });
  }

  // ─── Attendance ───────────────────────────────────────────
  clockIn(data) {
    return this.request('/attendance/clock-in', { method: 'POST', body: JSON.stringify(data) });
  }

  clockOut(data) {
    return this.request('/attendance/clock-out', { method: 'POST', body: JSON.stringify(data) });
  }

  getTodayAttendance() {
    return this.request('/attendance/today');
  }

  undoAutoClockIn(attendanceId) {
    return this.request(`/attendance/${attendanceId}/undo-auto-clockin`, { method: 'POST' });
  }

  reportMissedClockIn(data) {
    return this.request('/attendance/missed-clock-in', { method: 'POST', body: JSON.stringify(data) });
  }

  getAttendanceHistory(params = {}) {
    const q = new URLSearchParams(params).toString();
    return this.request(`/attendance${q ? `?${q}` : ''}`);
  }

  getAttendanceReport(params = {}) {
    const q = new URLSearchParams(params).toString();
    return this.request(`/attendance/report${q ? `?${q}` : ''}`);
  }

  getStaffToday(params = {}) {
    const q = new URLSearchParams(params).toString();
    return this.request(`/attendance/staff-today${q ? `?${q}` : ''}`);
  }

  // ─── Outdoor Duty ─────────────────────────────────────────
  requestOutdoorDuty(data) {
    return this.request('/attendance/outdoor-duty', { method: 'POST', body: JSON.stringify(data) });
  }

  getOutdoorDutyRequests(params = {}) {
    const q = new URLSearchParams(params).toString();
    return this.request(`/attendance/outdoor-duty${q ? `?${q}` : ''}`);
  }

  approveOutdoorDuty(id) {
    return this.request(`/attendance/outdoor-duty/${id}/approve`, { method: 'PUT' });
  }

  rejectOutdoorDuty(id) {
    return this.request(`/attendance/outdoor-duty/${id}/reject`, { method: 'PUT' });
  }

  completeOutdoorDuty(id) {
    return this.request(`/attendance/outdoor-duty/${id}/complete`, { method: 'PUT' });
  }

  // ─── Salary Advances ─────────────────────────────────────
  requestSalaryAdvance(data) {
    return this.request('/attendance/salary-advance', { method: 'POST', body: JSON.stringify(data) });
  }

  getSalaryAdvances(params = {}) {
    const q = new URLSearchParams(params).toString();
    return this.request(`/attendance/salary-advances${q ? `?${q}` : ''}`);
  }

  approveSalaryAdvance(id) {
    return this.request(`/attendance/salary-advance/${id}/approve`, { method: 'PUT' });
  }

  rejectSalaryAdvance(id) {
    return this.request(`/attendance/salary-advance/${id}/reject`, { method: 'PUT' });
  }

  repaySalaryAdvance(id, data) {
    return this.request(`/attendance/salary-advance/${id}/repay`, { method: 'PUT', body: JSON.stringify(data) });
  }

  // ─── Shift Management ────────────────────────────────────
  getShifts(params = {}) {
    const q = new URLSearchParams(params).toString();
    return this.request(`/staff/shifts${q ? `?${q}` : ''}`);
  }

  createShift(data) {
    return this.request('/staff/shifts', { method: 'POST', body: JSON.stringify(data) });
  }

  deleteShift(id) {
    return this.request(`/staff/shifts/${id}`, { method: 'DELETE' });
  }

  // ─── Salary Management ───────────────────────────────────
  // Whose pay I may see: { all: true } for the owner, else { all: false, ids } (own id first).
  getPayAccess() {
    return this.request('/staff/pay-access');
  }

  // Owner only: the people whose pay a manager may see.
  getPayViewers(managerId) {
    return this.request(`/staff/pay-viewers/${managerId}`);
  }

  setPayViewers(managerId, employeeIds) {
    return this.request(`/staff/pay-viewers/${managerId}`, { method: 'PUT', body: JSON.stringify({ employee_ids: employeeIds }) });
  }

  getSalaries(params = {}) {
    const q = new URLSearchParams(params).toString();
    return this.request(`/staff/salaries${q ? `?${q}` : ''}`);
  }

  setSalary(data) {
    return this.request('/staff/salaries', { method: 'POST', body: JSON.stringify(data) });
  }

  // Owner only. advanceLimit: number, or null to use the shop limit.
  setAdvanceLimit(userId, advanceLimit) {
    return this.request(`/staff/salaries/${userId}/advance-limit`, { method: 'PUT', body: JSON.stringify({ advance_limit: advanceLimit }) });
  }

  getSalaryHistory(userId) {
    return this.request(`/staff/salaries/${userId}/history`);
  }

  // ─── Staff money (salary advance, shopping money, shop owes) ─────
  // A 409 from giveAdvance/giveShoppingMoney carries needs_pin in the thrown
  // error's body: err.body.needs_pin ('over_day' | 'over_month' | 'self'; newer apps also
  // accept 'over_limit'). Advances over a limit answer 'over_day' with generic copy that names no
  // amount; shopping money answers 'over_day' with its daily copy.
  getStaffMoneyPeople(params = {}) {
    return this.request(`/staff-money/people?${new URLSearchParams(params).toString()}`);
  }

  getStaffMoneyApprovers(params = {}) {
    return this.request(`/staff-money/approvers?${new URLSearchParams(params).toString()}`);
  }

  giveAdvance(data) {
    return this.request('/staff-money/advance', { method: 'POST', body: JSON.stringify(data) });
  }

  giveShoppingMoney(data) {
    return this.request('/staff-money/shopping', { method: 'POST', body: JSON.stringify(data) });
  }

  // ─── Rider km account ───────────────────────────────────
  // A 409 carries err.code: METER_DOWN, CONFIRM_BIG, SETTLED_RANGE (err.raw_message is the server text).
  getKmRiders(locationId) {
    return this.request(`/rider-km/riders${this._expenseQuery({ location_id: locationId })}`);
  }

  getRiderKm(userId) {
    return this.request(`/rider-km/${userId}`);
  }

  getMyRiderKm() {
    return this.request('/rider-km/mine');
  }

  getMyKmStatus() {
    return this.request('/rider-km/mine/status');
  }

  addMyKmReading(formData) {
    return this.request('/rider-km/mine/readings', {
      method: 'POST',
      body: formData,
      headers: {}, // Let browser set Content-Type for FormData
    });
  }

  addKmReading(body) {
    return this.request('/rider-km/readings', { method: 'POST', body: JSON.stringify(body) });
  }

  changeKmReading(id, body) {
    return this.request(`/rider-km/readings/${id}`, { method: 'PUT', body: JSON.stringify(body) });
  }

  removeKmReading(id) {
    return this.request(`/rider-km/readings/${id}`, { method: 'DELETE' });
  }

  answerKmGap(body) {
    return this.request('/rider-km/gaps', { method: 'POST', body: JSON.stringify(body) });
  }

  addKmCorrection(body) {
    return this.request('/rider-km/corrections', { method: 'POST', body: JSON.stringify(body) });
  }

  getKmRate() {
    return this.request('/rider-km/rate');
  }

  setKmRate(body) {
    return this.request('/rider-km/rate', { method: 'PUT', body: JSON.stringify(body) });
  }

  setKmUsualHome(userId, km) {
    return this.request(`/rider-km/${userId}/usual-home`, { method: 'PUT', body: JSON.stringify({ km }) });
  }

  getKmSettlements(params = {}) {
    return this.request(`/rider-km/settlements${this._expenseQuery(params)}`);
  }

  settleKm(userId, body) {
    return this.request(`/rider-km/${userId}/settle`, { method: 'POST', body: JSON.stringify(body) });
  }

  setRiderPetrol(itemId, on) {
    return this.request(`/expenses/items/${itemId}/rider-petrol`, { method: 'PUT', body: JSON.stringify({ on: !!on }) });
  }

  settleShoppingMoney(id, data) {
    return this.request(`/staff-money/${id}/settle`, { method: 'POST', body: JSON.stringify(data) });
  }

  cancelShoppingMoney(id) {
    return this.request(`/staff-money/${id}`, { method: 'DELETE' });
  }

  writeOffShoppingMoney(id, data = {}) {
    return this.request(`/staff-money/${id}/write-off`, { method: 'POST', body: JSON.stringify(data) });
  }

  getOpenStaffMoney(params = {}) {
    return this.request(`/staff-money/open?${new URLSearchParams(params).toString()}`);
  }

  getStaffMoneyHistory(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this.request(`/staff-money/history${query ? `?${query}` : ''}`);
  }

  getMyStaffMoney() {
    return this.request('/staff-money/mine');
  }

  // ─── Staff pay account (owner; getMyPay is the person's own payslip) ─────
  // start is an optional cycle start 'YYYY-MM-DD'. Server messages are shown as they come.
  getPayCard(userId) {
    return this.request(`/pay/card/${userId}`);
  }

  setPayCard(userId, body) {
    return this.request(`/pay/card/${userId}`, { method: 'PUT', body: JSON.stringify(body) });
  }

  getPayPeople() {
    return this.request('/pay/people');
  }

  getPayCycle(userId, start) {
    return this.request(`/pay/${userId}/cycle${start ? `?start=${encodeURIComponent(start)}` : ''}`);
  }

  // mark: 'present' | 'half' | 'leave' | 'absent', or null to clear the day.
  setPayMark(userId, date, mark) {
    return this.request(`/pay/${userId}/marks`, { method: 'PUT', body: JSON.stringify({ date, mark }) });
  }

  addPayLine(userId, body) {
    return this.request(`/pay/${userId}/lines`, { method: 'POST', body: JSON.stringify(body) });
  }

  removePayLine(id) {
    return this.request(`/pay/lines/${id}`, { method: 'DELETE' });
  }

  // body: { cycle_start, amount, method, expected_due, take_shopping?, apply_km? }
  payNow(userId, body) {
    return this.request(`/pay/${userId}/pay`, { method: 'POST', body: JSON.stringify(body) });
  }

  // body: { cycle_start, leave_choice }
  lockPayCycle(userId, body) {
    return this.request(`/pay/${userId}/lock`, { method: 'POST', body: JSON.stringify(body) });
  }

  // Staff loans (owner). Server messages are shown as they come.
  giveLoan(userId, body) {
    return this.request(`/pay/${userId}/loans`, { method: 'POST', body: JSON.stringify(body) });
  }

  loanFromAdvance(userId, body) {
    return this.request(`/pay/${userId}/loans/from-advance`, { method: 'POST', body: JSON.stringify(body) });
  }

  setLoanCut(loanId, body) {
    return this.request(`/pay/loans/${loanId}/cut`, { method: 'PUT', body: JSON.stringify(body) });
  }

  closeLoan(loanId, body) {
    return this.request(`/pay/loans/${loanId}/close`, { method: 'POST', body: JSON.stringify(body) });
  }

  getMyPay(start) {
    return this.request(`/pay/mine${start ? `?start=${encodeURIComponent(start)}` : ''}`);
  }

  getPayslip(userId, start) {
    return this.request(`/pay/${userId}/payslip${start ? `?start=${encodeURIComponent(start)}` : ''}`);
  }

  payBackOwes(id, data) {
    return this.request(`/staff-money/owes/${id}/pay-back`, { method: 'POST', body: JSON.stringify(data) });
  }

  keepOwes(id, data = {}) {
    return this.request(`/staff-money/owes/${id}/keep`, { method: 'POST', body: JSON.stringify(data) });
  }

  writeOffOwes(id, data = {}) {
    return this.request(`/staff-money/owes/${id}/write-off`, { method: 'POST', body: JSON.stringify(data) });
  }

  // ─── Payroll ─────────────────────────────────────────────
  calculatePayroll(data) {
    return this.request('/staff/payroll/calculate', { method: 'POST', body: JSON.stringify(data) });
  }

  editPayrollDay(data) {
    return this.request('/staff/payroll/attendance-day', { method: 'PUT', body: JSON.stringify(data) });
  }

  disburseSalary(data) {
    return this.request('/staff/payroll/disburse', { method: 'POST', body: JSON.stringify(data) });
  }

  getPayrollHistory(params = {}) {
    const q = new URLSearchParams(params).toString();
    return this.request(`/staff/payroll/history${q ? `?${q}` : ''}`);
  }

  // ─── Geofence Events ─────────────────────────────────────
  recordGeofenceEvent(data) {
    return this.request('/staff/geofence-event', { method: 'POST', body: JSON.stringify(data) });
  }

  // ─── Delivery Tracking ───────────────────────────────────
  recordDeliveryLocation(data) {
    return this.request('/delivery-tracking/location', { method: 'POST', body: JSON.stringify(data) });
  }

  getActiveDeliveryPartners() {
    return this.request('/delivery-tracking/active-partners');
  }

  getDeliveryRoute(deliveryId) {
    return this.request(`/delivery-tracking/route/${deliveryId}`);
  }

  getDeliveryDailySummary(params = {}) {
    const q = new URLSearchParams(params).toString();
    return this.request(`/delivery-tracking/daily-summary${q ? `?${q}` : ''}`);
  }

  getPartnerLatestPosition(userId) {
    return this.request(`/delivery-tracking/latest/${userId}`);
  }

  getPartnerPerformance(userId, days = 30) {
    return this.request(`/delivery-tracking/performance/${userId}?days=${days}`);
  }

  // ─── Reports ─────────────────────────────────────────────
  getReportsDashboard(params = {}) {
    const q = new URLSearchParams(params).toString();
    return this.request(`/reports/dashboard${q ? `?${q}` : ''}`);
  }

  getSalesSummary(params = {}) {
    const q = new URLSearchParams(params).toString();
    return this.request(`/reports/sales-summary${q ? `?${q}` : ''}`);
  }

  getInventoryReport(params = {}) {
    const q = new URLSearchParams(params).toString();
    return this.request(`/reports/inventory${q ? `?${q}` : ''}`);
  }

  getCustomerInsights(params = {}) {
    const q = new URLSearchParams(params).toString();
    return this.request(`/reports/customer-insights${q ? `?${q}` : ''}`);
  }

  getEmployeePerformance(params = {}) {
    const q = new URLSearchParams(params).toString();
    return this.request(`/reports/employee-performance${q ? `?${q}` : ''}`);
  }

  getStaffSales(params = {}) {
    const q = new URLSearchParams(params).toString();
    return this.request(`/reports/staff-sales${q ? `?${q}` : ''}`);
  }

  getStaffSalesFor(userId, params = {}) {
    const q = new URLSearchParams(params).toString();
    return this.request(`/reports/staff-sales/${userId}/sales${q ? `?${q}` : ''}`);
  }

  // ─── Notifications ─────────────────────────────────────────
  // session: the sign-in it is for, which may not be the current one any more.
  registerPushToken(token, platform, session) {
    return this.request('/notifications/register-token', {
      method: 'POST', body: JSON.stringify({ token, platform }), noAuth: true, headers: { Authorization: `Bearer ${session}` },
    });
  }

  releasePushToken(token, session) {
    return this.request('/notifications/release-token', {
      method: 'POST', body: JSON.stringify({ token }), noAuth: true, headers: { Authorization: `Bearer ${session}` },
    });
  }

  unregisterPushToken(token, session) {
    return this.request('/notifications/unregister-token', {
      method: 'DELETE', body: JSON.stringify({ token }), noAuth: true, headers: { Authorization: `Bearer ${session}` },
    });
  }

  getNotifications(params = {}) {
    const q = new URLSearchParams(params).toString();
    return this.request(`/notifications${q ? `?${q}` : ''}`);
  }

  getUnreadCount() {
    return this.request('/notifications/unread-count');
  }

  markNotificationRead(id) {
    return this.request(`/notifications/${id}/read`, { method: 'PUT' });
  }

  // priority 'normal' leaves urgent alerts unread (the list's "Mark routine as read").
  markAllNotificationsRead(priority) {
    return this.request(`/notifications/read-all${priority ? `?priority=${priority}` : ''}`, { method: 'PUT' });
  }

  // ─── Design gallery (/api/gallery) ──────────────────────────
  galleryDesigns(params = {}) {
    const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();
    return this.request(`/gallery/designs${qs ? `?${qs}` : ''}`);
  }
  galleryDesign(idOrCode) {
    return this.request(`/gallery/designs/${encodeURIComponent(idOrCode)}`);
  }
  // file: a web File, or { uri, name, type } on native. fields: { type_id, taken_at }.
  // onProgress(0..1) is called while the file goes up.
  async galleryUpload(file, fields = {}, onProgress) {
    const formData = new FormData();
    formData.append('file', file);
    Object.entries(fields).forEach(([k, v]) => { if (v !== undefined && v !== null && v !== '') formData.append(k, String(v)); });
    const usedToken = this.token;
    const device = await deviceHeaders();
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${API_BASE_URL}/gallery/upload`);
      if (usedToken) xhr.setRequestHeader('Authorization', `Bearer ${usedToken}`);
      Object.entries(device).forEach(([k, v]) => xhr.setRequestHeader(k, v));
      if (onProgress && xhr.upload) {
        xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
      }
      xhr.onload = () => {
        let data = {};
        try { data = JSON.parse(xhr.responseText); } catch (e) { data = {}; }
        if (xhr.status >= 200 && xhr.status < 300) { resolve(data); return; }
        const failure = { status: xhr.status, message: data.message || '', errors: data.errors, code: data.code, body: data };
        this.noteShiftRefusal(failure, usedToken);
        // The server's own copy for too-big (413) and disk-full (507) is already plain: keep it as is.
        const keep = (xhr.status === 413 || xhr.status === 507) && failure.message;
        reject({ ...failure, raw_message: failure.message, message: keep ? failure.message : friendlyMessage(failure) });
      };
      xhr.onerror = () => reject({ status: 0, raw_message: 'network', message: NETWORK_MESSAGE });
      xhr.send(formData);
    });
  }
  galleryBulk(body) {
    return this.request('/gallery/designs/bulk', { method: 'POST', body: JSON.stringify(body) });
  }
  galleryUpdate(id, body) {
    return this.request(`/gallery/designs/${id}`, { method: 'PUT', body: JSON.stringify(body) });
  }
  galleryUnarchive(id) {
    return this.request(`/gallery/designs/${id}/unarchive`, { method: 'POST' });
  }
  galleryMerge(ids) {
    return this.request('/gallery/designs/merge', { method: 'POST', body: JSON.stringify({ design_ids: ids }) });
  }
  galleryKeepMedia(id) {
    return this.request(`/gallery/media/${id}/keep`, { method: 'POST' });
  }
  galleryDeleteMedia(id) {
    return this.request(`/gallery/media/${id}`, { method: 'DELETE' });
  }
  galleryDeleteForever(ids) {
    return this.request('/gallery/designs/delete-forever', { method: 'POST', body: JSON.stringify({ design_ids: ids }) });
  }
  gallerySetCover(id, mediaId) {
    return this.request(`/gallery/designs/${id}/cover`, { method: 'PUT', body: JSON.stringify({ media_id: mediaId }) });
  }
  galleryTypes() {
    return this.request('/gallery/types');
  }
  galleryTags() {
    return this.request('/gallery/tags');
  }
  galleryCreateTag(body) {
    return this.request('/gallery/tags', { method: 'POST', body: JSON.stringify(body) });
  }
  galleryRenameTag(id, name) {
    return this.request(`/gallery/tags/${id}`, { method: 'PUT', body: JSON.stringify({ name }) });
  }
  galleryDeleteTag(id) {
    return this.request(`/gallery/tags/${id}`, { method: 'DELETE' });
  }
  // body with an id edits that type (PUT), without one creates it (POST). Owner only.
  gallerySaveType(body) {
    const { id, ...rest } = body || {};
    return id
      ? this.request(`/gallery/types/${id}`, { method: 'PUT', body: JSON.stringify(rest) })
      : this.request('/gallery/types', { method: 'POST', body: JSON.stringify(rest) });
  }
  // Watermark logo (owner). asset: { uri, fileName, mimeType } from the image picker.
  async galleryUploadWatermarkLogo(asset) {
    const uri = asset && asset.uri;
    const isPng = /png/i.test((asset && asset.mimeType) || '') || /\.png(\?|$)/i.test(uri || '');
    const name = (asset && asset.fileName) || (isPng ? 'logo.png' : 'logo.jpg');
    const type = (asset && asset.mimeType) || (isPng ? 'image/png' : 'image/jpeg');
    const formData = new FormData();
    if (Platform.OS === 'web') {
      const response = await fetch(uri);
      formData.append('logo', await response.blob(), name);
    } else {
      formData.append('logo', { uri, name, type });
    }
    return this.request('/gallery/watermark-logo', { method: 'POST', body: formData, headers: {} });
  }
  galleryRemoveWatermarkLogo() {
    return this.request('/gallery/watermark-logo', { method: 'DELETE' });
  }
  galleryWatermarkPreview() {
    return this.request('/gallery/watermark-preview');
  }
  // Watermarked pictures only, for showing a customer on the screen.
  galleryCustomerView(designIds) {
    return this.request('/gallery/customer-view', { method: 'POST', body: JSON.stringify({ design_ids: designIds }) });
  }
  galleryShare(ids) {
    return this.request('/gallery/share', { method: 'POST', body: JSON.stringify({ design_ids: ids }) });
  }
  galleryCreateLink(body) {
    return this.request('/gallery/links', { method: 'POST', body: JSON.stringify(body) });
  }
  galleryLinkDefaults() {
    return this.request('/gallery/link-defaults');
  }
  galleryLinks() {
    return this.request('/gallery/links');
  }
  gallerySwitchOffLink(id) {
    return this.request(`/gallery/links/${id}/off`, { method: 'POST' });
  }
  galleryBackupStatus() {
    return this.request('/gallery/backup-status');
  }
  // Owner: who opened, shared or downloaded. { designId } or { userId }.
  galleryViews({ designId, userId } = {}) {
    const q = designId ? `design_id=${encodeURIComponent(designId)}` : `user_id=${encodeURIComponent(userId)}`;
    return this.request(`/gallery/views?${q}`);
  }
  // The iPhone app saw a screenshot while this design was open.
  galleryLogScreenshot(designId) {
    return this.request('/gallery/views', { method: 'POST', body: JSON.stringify({ design_id: designId, action: 'screenshot' }) });
  }
  // Public link page: never sends the staff token.
  galleryPublic(token) {
    return this.request(`/gallery-public/${encodeURIComponent(token)}`, { noAuth: true });
  }
}

export default new ApiService();
