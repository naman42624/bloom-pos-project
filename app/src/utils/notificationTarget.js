// Where a notification takes a person: the one table for the urgent banner,
// the notification list and phone push taps. Pure, no React in here.
import { parseData } from './alertRules';
import { payNoteTarget } from './payAccount';

const OWNERS = ['owner', 'manager'];
const COUNTER = ['employee', 'counter_staff'];
const STAFF = [...OWNERS, ...COUNTER, 'florist_staff', 'delivery_partner'];

function ordersTab(role) {
  if (OWNERS.includes(role)) return 'Orders';
  if (COUNTER.includes(role)) return 'EmployeeOrders';
  return null;
}

// data: the notification's data (object or JSON string).
// Returns { tab, screen, params } (no screen = just the tab), or null.
export function notificationTarget(value, role) {
  const data = parseData(value);
  const orders = ordersTab(role);
  const at = (tab, screen, params) => (tab ? { tab, screen, params } : null);
  const pay = payNoteTarget(data, role);
  if (pay) return at('More', 'PayAccount', pay);
  switch (data.screen) {
    case 'SpareBills':
      return role === 'owner' ? at('More', 'Accounting', { tab: 'spares' }) : null;
    case 'SaleDetail':
      if (!data.saleId || !STAFF.includes(role)) return null;
      return at(orders || (role === 'florist_staff' ? 'Florist' : 'Dashboard'), 'SaleDetail', { saleId: data.saleId });
    case 'DeliveryDetail':
      if (!data.deliveryId || !STAFF.includes(role)) return null;
      return at(orders || (role === 'delivery_partner' ? 'Deliveries' : 'Dashboard'), 'DeliveryDetail', { deliveryId: data.deliveryId });
    case 'Deliveries':
      if (role === 'delivery_partner') return at('Deliveries', 'MyDeliveries');
      return at(orders, 'DeliveriesList');
    case 'OrderRequests':
      return at(orders, 'OrderRequests');
    case 'ProductionQueue':
      return STAFF.includes(role) ? at(role === 'florist_staff' ? 'Florist' : 'Dashboard', 'ProductionQueue') : null;
    case 'MaterialDetail':
      return data.materialId && STAFF.includes(role) ? at('Dashboard', 'MaterialDetail', { materialId: data.materialId }) : null;
    case 'CustomerOrderDetail':
      return data.saleId && role === 'customer' ? at('MyOrders', 'CustomerOrderDetail', { saleId: data.saleId }) : null;
    case 'Attendance':
      // Their own tab. Owner and manager have no such tab.
      return STAFF.includes(role) && !OWNERS.includes(role) ? at('Attendance') : null;
    case 'AttendanceHub':
      return OWNERS.includes(role) ? at('More', 'AttendanceHub') : null;
    default:
      return null;
  }
}

export function notificationListTarget(role) {
  return { tab: role === 'delivery_partner' ? 'Deliveries' : 'Dashboard', screen: 'Notifications', params: undefined };
}

// How to get there from the tabs as they are now, without closing anything:
// { push: stack key } puts the screen on top of that tab, { focus } only shows
// the tab, { nested } opens a tab not visited yet. null = no such tab.
export function openPlan(tabState, target) {
  const route = tabState && (tabState.routes || []).find((r) => r.name === target.tab);
  if (!route) return null;
  if (!target.screen) return { focus: true };
  const stack = route.state;
  if (!stack || !stack.key) return { nested: true };
  const top = stack.routes[stack.index ?? stack.routes.length - 1];
  const want = target.params || {};
  const sameTop = top && top.name === target.screen
    && Object.keys(want).every((k) => String((top.params || {})[k]) === String(want[k]));
  return sameTop ? { focus: true } : { push: stack.key };
}
