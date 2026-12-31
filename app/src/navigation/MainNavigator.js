import React from 'react';
import { TouchableOpacity, Text } from 'react-native';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { CommonActions } from '@react-navigation/native';
import { Ionicons } from '@expo/vector-icons';
import Constants from 'expo-constants';
import { useAuth } from '../context/AuthContext';
import useGeofence from '../hooks/useGeofence';
import LocationNoticeSheet from '../components/LocationNoticeSheet';
import { canAutoClockIn } from '../utils/geofenceRule';
import useDeliveryTracking from '../hooks/useDeliveryTracking';
import { RiderSharingProvider } from '../context/RiderSharingContext';

import DashboardScreen from '../screens/DashboardScreen';
import DashboardScreenV2 from '../screens/DashboardScreenV2';
import LocationsScreen from '../screens/LocationsScreen';
import LocationDetailScreen from '../screens/LocationDetailScreen';
import LocationFormScreen from '../screens/LocationFormScreen';
import UsersScreen from '../screens/UsersScreen';
import UserFormScreen from '../screens/UserFormScreen';
import AddHelperScreen from '../screens/AddHelperScreen';
import HelperJoinQRScreen from '../screens/HelperJoinQRScreen';
import ProfileScreen from '../screens/ProfileScreen';
import SettingsScreen from '../screens/SettingsScreen';
import QuickSaleTilesScreen from '../screens/QuickSaleTilesScreen';
import GallerySettingsScreen from '../screens/GallerySettingsScreen';
import ShiftPassSettingsScreen from '../screens/ShiftPassSettingsScreen';
import GalleryViewsScreen from '../screens/GalleryViewsScreen';
import BillSettingsScreen from '../screens/BillSettingsScreen';
import ReminderSettingsScreen from '../screens/ReminderSettingsScreen';
import DataManagementScreen from '../screens/DataManagementScreen';

// Phase 2 — Inventory
import CategoriesScreen from '../screens/CategoriesScreen';
import CategoryDetailScreen from '../screens/CategoryDetailScreen';
import CategoryFormScreen from '../screens/CategoryFormScreen';
import MaterialsScreen from '../screens/MaterialsScreen';
import MaterialDetailScreen from '../screens/MaterialDetailScreen';
import MaterialFormScreen from '../screens/MaterialFormScreen';
import SuppliersScreen from '../screens/SuppliersScreen';
import SupplierDetailScreen from '../screens/SupplierDetailScreen';
import SupplierFormScreen from '../screens/SupplierFormScreen';
import PurchaseOrdersScreen from '../screens/PurchaseOrdersScreen';
import PurchaseOrderDetailScreen from '../screens/PurchaseOrderDetailScreen';
import PurchaseOrderFormScreen from '../screens/PurchaseOrderFormScreen';
import StockOverviewScreen from '../screens/StockOverviewScreen';
import StockArrivedScreen from '../screens/StockArrivedScreen';
import StockCountScreen from '../screens/StockCountScreen';
import StockThrownAwayScreen from '../screens/StockThrownAwayScreen';
import StockItemFormScreen from '../screens/StockItemFormScreen';
import StockVariantHistoryScreen from '../screens/StockVariantHistoryScreen';
import InventoryMetricsScreen from '../screens/InventoryMetricsScreen';
import StockAdjustScreen from '../screens/StockAdjustScreen';
import StockTransfersScreen from '../screens/StockTransfersScreen';
import StockTransferFormScreen from '../screens/StockTransferFormScreen';

// Phase 3 — Products & QR
import ProductsScreen from '../screens/ProductsScreen';
import ProductDetailScreen from '../screens/ProductDetailScreen';
import ProductFormScreen from '../screens/ProductFormScreen';
import ProductStockScreen from '../screens/ProductStockScreen';
import QRScannerScreen from '../screens/QRScannerScreen';
import LabelSheetScreen from '../screens/LabelSheetScreen';
import QuickTagScreen from '../screens/QuickTagScreen';

// Phase 4 — POS & Sales
import POSScreen from '../screens/POSScreen';
import QuickCheckoutScreen from '../screens/QuickCheckoutScreen';
import SaleDraftsScreen from '../screens/SaleDraftsScreen';
import SaleDetailScreen from '../screens/SaleDetailScreen';
import SalesScreen from '../screens/SalesScreen';
import CashRegisterScreen from '../screens/CashRegisterScreen';
import RefundSaleScreen from '../screens/RefundSaleScreen';
import AddPaymentScreen from '../screens/AddPaymentScreen';
import ExpensesScreen from '../screens/ExpensesScreen';
import ExpenseItemScreen from '../screens/ExpenseItemScreen';
import ShoppingMoneyBackScreen from '../screens/ShoppingMoneyBackScreen';
import RiderKmScreen from '../screens/RiderKmScreen';
import RiderKmListScreen from '../screens/RiderKmListScreen';
import ShoppingMoneyHistoryScreen from '../screens/ShoppingMoneyHistoryScreen';
import ExpenseItemsScreen from '../screens/ExpenseItemsScreen';
import SortExpensesScreen from '../screens/SortExpensesScreen';

// Phase 5 — Customers
import CustomersScreen from '../screens/CustomersScreen';
import CustomerDetailScreen from '../screens/CustomerDetailScreen';
import CustomerFormScreen from '../screens/CustomerFormScreen';
import CustomerCreditRecordsScreen from '../screens/CustomerCreditRecordsScreen';

// Production Queue
import ProductionQueueScreen from '../screens/ProductionQueueScreen';
import ProduceScreen from '../screens/ProduceScreen';
import CompletedTasksScreen from '../screens/CompletedTasksScreen';

// Phase 7 — Orders & Delivery
import DeliveriesScreen from '../screens/DeliveriesScreen';
import DeliveryDetailScreen from '../screens/DeliveryDetailScreen';
import SettlementsScreen from '../screens/SettlementsScreen';
import PickupOrdersScreen from '../screens/PickupOrdersScreen';
import CustomerOrdersScreen from '../screens/CustomerOrdersScreen';

// More hub
import MoreScreen from '../screens/MoreScreen';
import OrdersHubScreen from '../screens/OrdersHubScreen';
import OrdersInboxScreen from '../screens/OrdersInboxScreen';
import LogOrderScreen from '../screens/LogOrderScreen';
import OrderRequestsScreen from '../screens/OrderRequestsScreen';
import PasteOrderScreen from '../screens/PasteOrderScreen';
import PasteWordsScreen from '../screens/PasteWordsScreen';

// Recurring Orders
import RecurringOrdersScreen from '../screens/RecurringOrdersScreen';
import AddRecurringOrderScreen from '../screens/AddRecurringOrderScreen';
import CustomerShopScreen from '../screens/CustomerShopScreen';

// Phase 8 — Attendance
import AttendanceScreen from '../screens/AttendanceScreen';
import AttendanceHubScreen from '../screens/AttendanceHubScreen';
import TeamAttendanceScreen from '../screens/TeamAttendanceScreen';

// Phase 9 — Reports
import ReportsHubScreen from '../screens/ReportsHubScreen';
import StaffSalesScreen from '../screens/StaffSalesScreen';
import OwnerBookScreen from '../screens/OwnerBookScreen';
import StaffSalesPersonScreen from '../screens/StaffSalesPersonScreen';
import SpareBillsScreen from '../screens/SpareBillsScreen';
import AccountingScreen from '../screens/AccountingScreen';
import HandBillScreen from '../screens/HandBillScreen';
import SalesReportScreen from '../screens/SalesReportScreen';
import InventoryReportScreen from '../screens/InventoryReportScreen';
import CustomerInsightsScreen from '../screens/CustomerInsightsScreen';
import EmployeePerformanceScreen from '../screens/EmployeePerformanceScreen';
import StaffAttendanceScreen from '../screens/StaffAttendanceScreen';
import AttendanceReportScreen from '../screens/AttendanceReportScreen';
import SalaryAdvancesScreen from '../screens/SalaryAdvancesScreen';
import ShiftManagementScreen from '../screens/ShiftManagementScreen';
import SalaryManagementScreen from '../screens/SalaryManagementScreen';
import PayAccountScreen from '../screens/PayAccountScreen';
import MyPayScreen from '../screens/MyPayScreen';
import LiveDeliveryMapScreen from '../screens/LiveDeliveryMapScreen';
import NotificationCenterScreen from '../screens/NotificationCenterScreen';

// Helpers (temporary staff on their own phone)
import HelperSellScreen from '../screens/helper/SellScreen';
import HelperMySalesScreen from '../screens/helper/MySalesScreen';
import NotificationBell from '../components/NotificationBell';
import SwitchUserButton from '../components/SwitchUserButton';
import HeaderActions from '../components/HeaderActions';
import GalleryScreen from '../screens/GalleryScreen';
import GalleryDesignScreen from '../screens/GalleryDesignScreen';
import GalleryUploadScreen from '../screens/GalleryUploadScreen';
import GalleryShowScreen from '../screens/GalleryShowScreen';
import GalleryLinksScreen from '../screens/GalleryLinksScreen';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Colors, FontSize, Spacing } from '../constants/theme';

const Tab = createBottomTabNavigator();
const Stack = createNativeStackNavigator();

// Tapping a tab always shows that tab's first screen. React Navigation 7's
// navigate() pushes a new copy instead of going back, so screens other tabs
// opened inside this one (Home's Settle Now opens Settlements in the POS
// tab) stayed on top: the POS tab showed Settlements, and back led nowhere
// useful. If the first screen is already at the bottom it is kept, with its
// state (a half-built Quick Checkout cart survives); otherwise the tab
// starts fresh on it.
function goToTabRoot(navigation, route, tab, root) {
  // The route handed to the listener can be an old copy without its nested
  // state, so read this tab's stack from the tab navigator as it is now.
  // The change is made by the tab navigator itself: an action aimed at the
  // inner stack from here is never handled (actions only travel upward).
  const tabState = navigation.getState && navigation.getState();
  const idx = tabState && Array.isArray(tabState.routes) ? tabState.routes.findIndex((r) => r.name === tab) : -1;
  const tabRoute = idx >= 0 ? tabState.routes[idx] : null;
  const stack = tabRoute && tabRoute.state;
  if (stack && Array.isArray(stack.routes) && stack.routes.length > 0) {
    let nextStack = null;
    if (stack.routes[0].name === root) {
      // Same first screen (same key, so it keeps what was typed): drop what is on top.
      if (stack.index > 0) nextStack = { ...stack, index: 0, routes: [stack.routes[0]] };
    } else {
      nextStack = { routes: [{ name: root }], index: 0 };
    }
    if (nextStack) {
      navigation.dispatch(CommonActions.reset({
        ...tabState,
        index: idx,
        routes: tabState.routes.map((r, i) => (i === idx ? { ...r, state: nextStack } : r)),
      }));
      return;
    }
  } else if (tabRoute && tabRoute.params && tabRoute.params.screen && tabRoute.params.screen !== root) {
    // No stack stored yet, only the "open this screen" request another tab
    // sent (navigate('POS', { screen: 'Settlements' })): the tab keeps
    // rebuilding that screen from it, so replace it with the first screen.
    navigation.dispatch(CommonActions.reset({
      ...tabState,
      index: idx,
      routes: tabState.routes.map((r, i) => (i === idx
        ? { name: r.name, key: r.key, state: { routes: [{ name: root }], index: 0 } }
        : r)),
    }));
    return;
  }
  navigation.navigate(tab);
}

const stackScreenOptions = {
  headerStyle: { backgroundColor: Colors.surface },
  headerTintColor: Colors.text,
  headerTitleStyle: { fontWeight: '600' },
  contentStyle: { backgroundColor: Colors.background },
  headerRight: () => <SwitchUserButton />,
};

// ─── Dashboard Stack ────────────────────────────────────────
function DashboardStack() {
  const { settings } = useAuth();
  const useV2 = settings?.pref_new_v2_ui?.value === '1';
  const DashComponent = useV2 ? DashboardScreenV2 : DashboardScreen;

  return (
    <Stack.Navigator screenOptions={stackScreenOptions}>
      <Stack.Screen
        name="DashboardHome"
        component={DashComponent}
        options={({ navigation }) => ({
          title: useV2 ? 'Dashboard V2' : 'Dashboard',
          headerRight: () => <HeaderActions navigation={navigation} showGallery />,
        })}
      />
      <Stack.Screen name="Notifications" component={NotificationCenterScreen} options={{ title: 'Notifications' }} />
      <Stack.Screen name="Gallery" component={GalleryScreen} options={{ title: 'Design Gallery' }} />
      <Stack.Screen name="GalleryDesign" component={GalleryDesignScreen} options={{ title: 'Design' }} />
      <Stack.Screen name="GalleryViews" component={GalleryViewsScreen} options={{ title: 'Who viewed' }} />
      <Stack.Screen name="GalleryUpload" component={GalleryUploadScreen} options={{ title: 'Upload Photos' }} />
      <Stack.Screen name="GalleryLinks" component={GalleryLinksScreen} options={{ title: 'Customer Links' }} />
      <Stack.Screen name="GalleryShow" component={GalleryShowScreen} options={{ headerShown: false, presentation: 'fullScreenModal' }} />
      <Stack.Screen name="SaleDrafts" component={SaleDraftsScreen} options={{ title: 'Saved Drafts' }} />
      <Stack.Screen name="SaleDetail" component={SaleDetailScreen} options={{ title: 'Sale Details' }} />
      <Stack.Screen name="AddPayment" component={AddPaymentScreen} options={{ title: 'Record Payment' }} />
      <Stack.Screen name="DeliveryDetail" component={DeliveryDetailScreen} options={{ title: 'Delivery' }} />
      <Stack.Screen name="LiveDeliveryMap" component={LiveDeliveryMapScreen} options={{ title: 'Live Tracking' }} />
      <Stack.Screen name="ProductionQueue" component={ProductionQueueScreen} options={{ title: 'Production Queue' }} />
      <Stack.Screen name="CompletedTasks" component={CompletedTasksScreen} options={{ title: 'Completed Tasks' }} />
      <Stack.Screen name="ProduceProduct" component={ProduceScreen} options={{ title: 'Produce Products' }} />
      <Stack.Screen name="RefundSale" component={RefundSaleScreen} options={{ title: 'Refund' }} />
      <Stack.Screen name="MaterialDetail" component={MaterialDetailScreen} options={{ title: 'Material Details' }} />
      <Stack.Screen name="ShoppingMoneyBack" component={ShoppingMoneyBackScreen} options={{ title: 'Shopping money' }} />
      <Stack.Screen name="RiderKm" component={RiderKmScreen} options={({ route }) => ({ title: route.params?.name ? `${route.params.name} · Km` : 'Km account' })} />
      <Stack.Screen name="RiderKmList" component={RiderKmListScreen} options={{ title: 'Rider km' }} />
      <Stack.Screen name="ShoppingMoneyHistory" component={ShoppingMoneyHistoryScreen} options={{ title: 'Shopping money history' }} />
    </Stack.Navigator>
  );
}

// ─── Locations Stack (Owner/Manager) ────────────────────────
function LocationsStack() {
  return (
    <Stack.Navigator screenOptions={stackScreenOptions}>
      <Stack.Screen
        name="LocationsList"
        component={LocationsScreen}
        options={{ title: 'Locations' }}
      />
      <Stack.Screen
        name="LocationDetail"
        component={LocationDetailScreen}
        options={{ title: 'Location Details' }}
      />
      <Stack.Screen
        name="LocationForm"
        component={LocationFormScreen}
        options={({ route }) => ({
          title: route.params?.location ? 'Edit Location' : 'New Location',
          presentation: 'modal',
        })}
      />
    </Stack.Navigator>
  );
}

// ─── Users Stack (Owner/Manager) ────────────────────────────
function UsersStack() {
  return (
    <Stack.Navigator screenOptions={stackScreenOptions}>
      <Stack.Screen
        name="UsersList"
        component={UsersScreen}
        options={{ title: 'Staff' }}
      />
      <Stack.Screen
        name="UserForm"
        component={UserFormScreen}
        options={({ route }) => ({
          title: route.params?.user ? 'Edit Staff' : 'Add Staff',
          presentation: 'modal',
        })}
      />
      <Stack.Screen name="AddHelper" component={AddHelperScreen} options={{ title: 'Add helper' }} />
      <Stack.Screen name="HelperJoinQR" component={HelperJoinQRScreen} options={{ title: 'Join code' }} />
    </Stack.Navigator>
  );
}

// ─── Inventory Stack (Owner/Manager/Employee) ──────────────
function InventoryStack() {
  return (
    <Stack.Navigator screenOptions={stackScreenOptions}>
      <Stack.Screen
        name="StockOverview"
        component={StockOverviewScreen}
        options={{ title: 'Stock' }}
      />
      {/* Stock by variant */}
      <Stack.Screen name="StockArrived" component={StockArrivedScreen} options={{ title: 'Stock arrived' }} />
      <Stack.Screen name="StockCount" component={StockCountScreen} options={{ title: 'Count' }} />
      <Stack.Screen name="StockThrownAway" component={StockThrownAwayScreen} options={{ title: 'Threw away' }} />
      <Stack.Screen name="StockItemForm" component={StockItemFormScreen} options={{ title: 'Item' }} />
      <Stack.Screen name="StockVariantHistory" component={StockVariantHistoryScreen} options={{ title: 'History' }} />
      {/* Categories */}
      <Stack.Screen name="Categories" component={CategoriesScreen} options={{ title: 'Categories' }} />
      <Stack.Screen name="CategoryDetail" component={CategoryDetailScreen} options={{ title: 'Category' }} />
      <Stack.Screen
        name="CategoryForm"
        component={CategoryFormScreen}
        options={({ route }) => ({ title: route.params?.category ? 'Edit Category' : 'New Category', presentation: 'modal' })}
      />
      {/* Materials */}
      <Stack.Screen name="Materials" component={MaterialsScreen} options={{ title: 'Materials' }} />
      <Stack.Screen name="MaterialDetail" component={MaterialDetailScreen} options={{ title: 'Material' }} />
      <Stack.Screen
        name="MaterialForm"
        component={MaterialFormScreen}
        options={({ route }) => ({ title: route.params?.material ? 'Edit Material' : 'New Material', presentation: 'modal' })}
      />
      {/* Suppliers */}
      <Stack.Screen name="Suppliers" component={SuppliersScreen} options={{ title: 'Suppliers' }} />
      <Stack.Screen name="SupplierDetail" component={SupplierDetailScreen} options={{ title: 'Supplier' }} />
      <Stack.Screen
        name="SupplierForm"
        component={SupplierFormScreen}
        options={({ route }) => ({ title: route.params?.supplier ? 'Edit Supplier' : 'New Supplier', presentation: 'modal' })}
      />
      {/* Purchase Orders */}
      <Stack.Screen name="PurchaseOrders" component={PurchaseOrdersScreen} options={{ title: 'Purchase Orders' }} />
      <Stack.Screen name="PurchaseOrderDetail" component={PurchaseOrderDetailScreen} options={{ title: 'Order Details' }} />
      <Stack.Screen
        name="PurchaseOrderForm"
        component={PurchaseOrderFormScreen}
        options={({ route }) => ({ title: route.params?.order ? 'Edit Order' : 'New Order', presentation: 'modal' })}
      />
      {/* Stock */}
      <Stack.Screen name="StockAdjust" component={StockAdjustScreen} options={{ title: 'Adjust Stock', presentation: 'modal' }} />
      <Stack.Screen name="InventoryMetrics" component={InventoryMetricsScreen} options={{ title: 'Inventory Metrics' }} />
      <Stack.Screen name="ProductStock" component={ProductStockScreen} options={{ title: 'Product Stock' }} />
      <Stack.Screen name="StockTransfers" component={StockTransfersScreen} options={{ title: 'Transfers' }} />
      <Stack.Screen
        name="StockTransferForm"
        component={StockTransferFormScreen}
        options={{ title: 'New Transfer', presentation: 'modal' }}
      />
      {/* Products */}
      <Stack.Screen name="Products" component={ProductsScreen} options={{ title: 'Products' }} />
      <Stack.Screen name="ProductDetail" component={ProductDetailScreen} options={{ title: 'Product' }} />
      <Stack.Screen
        name="ProductForm"
        component={ProductFormScreen}
        options={({ route }) => ({ title: route.params?.product ? 'Edit Product' : 'New Product', presentation: 'modal' })}
      />
      {/* QR */}
      <Stack.Screen name="QRScanner" component={QRScannerScreen} options={{ title: 'Scan QR Code' }} />
      <Stack.Screen name="QRLabel" component={LabelSheetScreen} options={{ title: 'Print Labels' }} />
      <Stack.Screen name="QuickTag" component={QuickTagScreen} options={{ title: 'Quick tag' }} />
    </Stack.Navigator>
  );
}

// ─── Customers Stack (Owner/Manager) ────────────────────────
function CustomersStack() {
  return (
    <Stack.Navigator screenOptions={stackScreenOptions}>
      <Stack.Screen name="CustomersList" component={CustomersScreen} options={{ title: 'Customers' }} />
      <Stack.Screen name="ReminderSettings" component={ReminderSettingsScreen} options={{ title: 'Customer reminders' }} />
      <Stack.Screen name="CustomerDetail" component={CustomerDetailScreen} options={{ title: 'Customer' }} />
      <Stack.Screen
        name="CustomerForm"
        component={CustomerFormScreen}
        options={({ route }) => ({ title: route.params?.customer ? 'Edit Customer' : 'New Customer', presentation: 'modal' })}
      />
      <Stack.Screen name="CustomerCreditRecords" component={CustomerCreditRecordsScreen} options={{ title: 'Credit Records' }} />
      <Stack.Screen name="SaleDetail" component={SaleDetailScreen} options={{ title: 'Sale Details' }} />
      <Stack.Screen name="RefundSale" component={RefundSaleScreen} options={{ title: 'Refund' }} />
      <Stack.Screen name="AddPayment" component={AddPaymentScreen} options={{ title: 'Record Payment' }} />
    </Stack.Navigator>
  );
}

// ─── Profile Stack ──────────────────────────────────────────
function ProfileStack() {
  return (
    <Stack.Navigator screenOptions={stackScreenOptions}>
      <Stack.Screen
        name="ProfileHome"
        component={ProfileScreen}
        options={({ navigation }) => ({
          title: 'Profile',
          headerRight: () => <HeaderActions navigation={navigation} />,
        })}
      />
      <Stack.Screen name="Settings" component={SettingsScreen} options={{ title: 'Settings' }} />
      <Stack.Screen name="QuickSaleTiles" component={QuickSaleTilesScreen} options={{ title: 'Quick sale buttons' }} />
      <Stack.Screen name="GallerySettings" component={GallerySettingsScreen} options={{ title: 'Gallery' }} />
      <Stack.Screen name="ShiftPassSettings" component={ShiftPassSettingsScreen} options={{ title: 'Shift pass' }} />
      <Stack.Screen name="BillSettings" component={BillSettingsScreen} options={{ title: 'Bill and GST' }} />
      <Stack.Screen name="ReminderSettings" component={ReminderSettingsScreen} options={{ title: 'Customer reminders' }} />
      <Stack.Screen name="ExpenseItem" component={ExpenseItemScreen} options={{ title: 'Expense item' }} />
      <Stack.Screen name="ShoppingMoneyBack" component={ShoppingMoneyBackScreen} options={{ title: 'Shopping money' }} />
      <Stack.Screen name="RiderKm" component={RiderKmScreen} options={({ route }) => ({ title: route.params?.name ? `${route.params.name} · Km` : 'Km account' })} />
      <Stack.Screen name="RiderKmList" component={RiderKmListScreen} options={{ title: 'Rider km' }} />
      <Stack.Screen name="ShoppingMoneyHistory" component={ShoppingMoneyHistoryScreen} options={{ title: 'Shopping money history' }} />
      <Stack.Screen name="ExpenseItems" component={ExpenseItemsScreen} options={{ title: 'Expense items' }} />
      <Stack.Screen name="SortExpenses" component={SortExpensesScreen} options={{ title: 'Sort older entries' }} />
      <Stack.Screen name="Locations" component={LocationsScreen} options={{ title: 'Locations' }} />
      <Stack.Screen name="LocationDetail" component={LocationDetailScreen} options={{ title: 'Location Details' }} />
      <Stack.Screen
        name="LocationForm"
        component={LocationFormScreen}
        options={({ route }) => ({ title: route.params?.location ? 'Edit Location' : 'New Location', presentation: 'modal' })}
      />
      <Stack.Screen name="Notifications" component={NotificationCenterScreen} options={{ title: 'Notifications' }} />
      {/* employee/counter_staff's own path to Customers (2026-09-13, staff-
          ux fix) — owner/manager already have it via the More tab; these
          two roles previously only had a small floating button on Orders
          Inbox, easy to forget was there. Registered locally here (not just
          reachable via the Orders Inbox button's cross-tab jump) so it also
          shows up as a real, browsable menu item on the tab these roles
          already open for account-level things. */}
      <Stack.Screen name="Customers" component={CustomersScreen} options={{ title: 'Customers' }} />
      {/* My money's "Ask for a salary advance" link (staff money B9): staff
          open Profile from this tab, so the screen must live here too. */}
      <Stack.Screen name="SalaryAdvances" component={SalaryAdvancesScreen} options={{ title: 'Salary Advances' }} />
      <Stack.Screen name="MyPay" component={MyPayScreen} options={{ title: 'My pay' }} />
    </Stack.Navigator>
  );
}

// ─── POS Stack ──────────────────────────────────────────────
function POSStack() {
  return (
    <Stack.Navigator screenOptions={stackScreenOptions}>
      <Stack.Screen name="QuickCheckout" component={QuickCheckoutScreen} options={{ title: 'Quick Checkout' }} />
      <Stack.Screen name="POSHome" component={POSScreen} options={{ title: 'Point of Sale' }} />
      <Stack.Screen name="SaleDrafts" component={SaleDraftsScreen} options={{ title: 'Saved Drafts' }} />
      <Stack.Screen name="SaleDetail" component={SaleDetailScreen} options={{ title: 'Sale Details' }} />
      <Stack.Screen name="RefundSale" component={RefundSaleScreen} options={{ title: 'Refund' }} />
      <Stack.Screen name="AddPayment" component={AddPaymentScreen} options={{ title: 'Record Payment' }} />
      <Stack.Screen name="QRScanner" component={QRScannerScreen} options={{ title: 'Scan QR' }} />
      <Stack.Screen name="QuickTag" component={QuickTagScreen} options={{ title: 'Quick tag' }} />
      <Stack.Screen name="CashRegister" component={CashRegisterScreen} options={{ title: 'Cash Register' }} />
      <Stack.Screen name="Expenses" component={ExpensesScreen} options={{ title: 'Expenses' }} />
      <Stack.Screen name="ExpenseItem" component={ExpenseItemScreen} options={{ title: 'Expense item' }} />
      <Stack.Screen name="ShoppingMoneyBack" component={ShoppingMoneyBackScreen} options={{ title: 'Shopping money' }} />
      <Stack.Screen name="RiderKm" component={RiderKmScreen} options={({ route }) => ({ title: route.params?.name ? `${route.params.name} · Km` : 'Km account' })} />
      <Stack.Screen name="RiderKmList" component={RiderKmListScreen} options={{ title: 'Rider km' }} />
      <Stack.Screen name="ShoppingMoneyHistory" component={ShoppingMoneyHistoryScreen} options={{ title: 'Shopping money history' }} />
      <Stack.Screen name="ExpenseItems" component={ExpenseItemsScreen} options={{ title: 'Expense items' }} />
      <Stack.Screen name="SortExpenses" component={SortExpensesScreen} options={{ title: 'Sort older entries' }} />
      <Stack.Screen name="Settlements" component={SettlementsScreen} options={{ title: 'Settlements' }} />
      <Stack.Screen name="ProductionQueue" component={ProductionQueueScreen} options={{ title: 'Production Queue' }} />
      <Stack.Screen name="CompletedTasks" component={CompletedTasksScreen} options={{ title: 'Completed Tasks' }} />
      <Stack.Screen name="ProduceProduct" component={ProduceScreen} options={{ title: 'Produce Products' }} />
      <Stack.Screen name="DeliveryDetail" component={DeliveryDetailScreen} options={{ title: 'Delivery' }} />
      <Stack.Screen name="LiveDeliveryMap" component={LiveDeliveryMapScreen} options={{ title: 'Live Tracking' }} />
    </Stack.Navigator>
  );
}

// ─── Sales Stack ────────────────────────────────────────────
function SalesStack() {
  return (
    <Stack.Navigator screenOptions={stackScreenOptions}>
      <Stack.Screen name="SalesList" component={SalesScreen} options={{ title: 'Sales' }} />
      <Stack.Screen name="SaleDetail" component={SaleDetailScreen} options={{ title: 'Sale Details' }} />
      <Stack.Screen name="RefundSale" component={RefundSaleScreen} options={{ title: 'Refund' }} />
      <Stack.Screen name="AddPayment" component={AddPaymentScreen} options={{ title: 'Record Payment' }} />
      <Stack.Screen name="CashRegister" component={CashRegisterScreen} options={{ title: 'Cash Register' }} />
      <Stack.Screen name="Expenses" component={ExpensesScreen} options={{ title: 'Expenses' }} />
      <Stack.Screen name="ExpenseItem" component={ExpenseItemScreen} options={{ title: 'Expense item' }} />
      <Stack.Screen name="ShoppingMoneyBack" component={ShoppingMoneyBackScreen} options={{ title: 'Shopping money' }} />
      <Stack.Screen name="RiderKm" component={RiderKmScreen} options={({ route }) => ({ title: route.params?.name ? `${route.params.name} · Km` : 'Km account' })} />
      <Stack.Screen name="RiderKmList" component={RiderKmListScreen} options={{ title: 'Rider km' }} />
      <Stack.Screen name="ShoppingMoneyHistory" component={ShoppingMoneyHistoryScreen} options={{ title: 'Shopping money history' }} />
      <Stack.Screen name="ExpenseItems" component={ExpenseItemsScreen} options={{ title: 'Expense items' }} />
      <Stack.Screen name="SortExpenses" component={SortExpensesScreen} options={{ title: 'Sort older entries' }} />
      <Stack.Screen name="Settlements" component={SettlementsScreen} options={{ title: 'Settlements' }} />
      <Stack.Screen name="ProductionQueue" component={ProductionQueueScreen} options={{ title: 'Production Queue' }} />
      <Stack.Screen name="CompletedTasks" component={CompletedTasksScreen} options={{ title: 'Completed Tasks' }} />
      <Stack.Screen name="ProduceProduct" component={ProduceScreen} options={{ title: 'Produce Products' }} />
      <Stack.Screen name="DeliveryDetail" component={DeliveryDetailScreen} options={{ title: 'Delivery' }} />
      <Stack.Screen name="LiveDeliveryMap" component={LiveDeliveryMapScreen} options={{ title: 'Live Tracking' }} />
    </Stack.Navigator>
  );
}

// ─── Orders Stack (Manager — Sales, Deliveries, Pickups, Settlements) ──
function OrdersStack() {
  return (
    <Stack.Navigator screenOptions={stackScreenOptions}>
      <Stack.Screen name="OrdersHub" component={OrdersHubScreen} options={{ title: 'Orders' }} />
      <Stack.Screen name="OrdersInbox" component={OrdersInboxScreen} options={{ title: 'Orders Inbox' }} />
      <Stack.Screen name="LogOrder" component={LogOrderScreen} options={{ title: 'Log Order' }} />
      <Stack.Screen name="PasteOrder" component={PasteOrderScreen} options={{ title: 'Paste WhatsApp order' }} />
      <Stack.Screen name="OrderRequests" component={OrderRequestsScreen} options={{ title: 'Order Requests' }} />
      <Stack.Screen name="SalesList" component={SalesScreen} options={{ title: 'Sales' }} />
      <Stack.Screen name="DeliveriesList" component={DeliveriesScreen} options={{ title: 'Deliveries' }} />
      <Stack.Screen name="DeliveryDetail" component={DeliveryDetailScreen} options={{ title: 'Delivery' }} />
      <Stack.Screen name="PickupOrders" component={PickupOrdersScreen} options={{ title: 'Pickup Orders' }} />
      <Stack.Screen name="Settlements" component={SettlementsScreen} options={{ title: 'Settlements' }} />
      <Stack.Screen name="SaleDetail" component={SaleDetailScreen} options={{ title: 'Sale Details' }} />
      <Stack.Screen name="RefundSale" component={RefundSaleScreen} options={{ title: 'Refund' }} />
      <Stack.Screen name="AddPayment" component={AddPaymentScreen} options={{ title: 'Record Payment' }} />
      <Stack.Screen name="CashRegister" component={CashRegisterScreen} options={{ title: 'Cash Register' }} />
      <Stack.Screen name="Expenses" component={ExpensesScreen} options={{ title: 'Expenses' }} />
      <Stack.Screen name="ExpenseItem" component={ExpenseItemScreen} options={{ title: 'Expense item' }} />
      <Stack.Screen name="ShoppingMoneyBack" component={ShoppingMoneyBackScreen} options={{ title: 'Shopping money' }} />
      <Stack.Screen name="RiderKm" component={RiderKmScreen} options={({ route }) => ({ title: route.params?.name ? `${route.params.name} · Km` : 'Km account' })} />
      <Stack.Screen name="RiderKmList" component={RiderKmListScreen} options={{ title: 'Rider km' }} />
      <Stack.Screen name="ShoppingMoneyHistory" component={ShoppingMoneyHistoryScreen} options={{ title: 'Shopping money history' }} />
      <Stack.Screen name="ExpenseItems" component={ExpenseItemsScreen} options={{ title: 'Expense items' }} />
      <Stack.Screen name="SortExpenses" component={SortExpensesScreen} options={{ title: 'Sort older entries' }} />
      <Stack.Screen name="ProductionQueue" component={ProductionQueueScreen} options={{ title: 'Production Queue' }} />
      <Stack.Screen name="CompletedTasks" component={CompletedTasksScreen} options={{ title: 'Completed Tasks' }} />
      <Stack.Screen name="ProduceProduct" component={ProduceScreen} options={{ title: 'Produce Products' }} />
      <Stack.Screen name="LiveDeliveryMap" component={LiveDeliveryMapScreen} options={{ title: 'Live Tracking' }} />
    </Stack.Navigator>
  );
}

// ─── Employee Orders Stack (Employee — Inbox, Log Order, and Sale Detail
// with its payment/delivery/live-tracking siblings so those buttons work;
// the full owner/manager OrdersStack also has Settlements/CashRegister/
// Expenses/ProductionQueue, which stay owner/manager-only per spec §5) ──
function EmployeeOrdersStack() {
  return (
    <Stack.Navigator screenOptions={stackScreenOptions}>
      <Stack.Screen name="OrdersInbox" component={OrdersInboxScreen} options={{ title: 'Orders Inbox' }} />
      <Stack.Screen name="LogOrder" component={LogOrderScreen} options={{ title: 'Log Order' }} />
      <Stack.Screen name="PasteOrder" component={PasteOrderScreen} options={{ title: 'Paste WhatsApp order' }} />
      <Stack.Screen name="OrderRequests" component={OrderRequestsScreen} options={{ title: 'Order Requests' }} />
      <Stack.Screen name="SaleDetail" component={SaleDetailScreen} options={{ title: 'Sale Details' }} />
      {/* Counter staff gained the Cancel/Refund buttons on SaleDetail
          2026-08-31 (canCancelOrRefund) but this stack never got the
          screen those buttons navigate to — added same day, same fix. */}
      <Stack.Screen name="RefundSale" component={RefundSaleScreen} options={{ title: 'Refund' }} />
      {/* Backend gained counter_staff pickup-payment-confirmation parity
          2026-09-01 (matching refund/cancel's precedent), but this was the
          only screen with the "mark picked up / collect payment" action
          and it was never reachable from here at all — added same day. */}
      <Stack.Screen name="PickupOrders" component={PickupOrdersScreen} options={{ title: 'Pickup Orders' }} />
      {/* Settlement permissions widened to counter_staff 2026-09-01
          (sub-project 4) — it's counter staff, not owner/manager, who
          physically take the cash handoff from a delivery partner here.
          SettlementsScreen already handled a non-manager caller correctly
          (its own useFocusEffect branches on isManager and scopes to just
          activeLocation otherwise) — it just had nowhere to be reached
          from in this stack. */}
      <Stack.Screen name="Settlements" component={SettlementsScreen} options={{ title: 'Settlements' }} />
      <Stack.Screen name="AddPayment" component={AddPaymentScreen} options={{ title: 'Record Payment' }} />
      <Stack.Screen name="DeliveryDetail" component={DeliveryDetailScreen} options={{ title: 'Delivery' }} />
      <Stack.Screen name="LiveDeliveryMap" component={LiveDeliveryMapScreen} options={{ title: 'Live Tracking' }} />
      {/* counter_staff gained delivery assign/cancel/reattempt parity
          2026-09-01 (sub-project 5, user confirmed) — DeliveriesScreen
          (the list + "at-risk"/overdue monitoring view, not just a single
          delivery's detail) was never reachable from here at all. */}
      <Stack.Screen name="DeliveriesList" component={DeliveriesScreen} options={{ title: 'Deliveries' }} />
      {/* Read access so counter staff can check a customer's outstanding
          balance without an active checkout (e.g. a phone call asking about
          dues) — CustomerDetailScreen/CustomersScreen already internally
          gate their owner/manager-only actions via `canManage`, so this is
          safe to expose; the backend already grants counter_staff full
          customers.js parity (2026-08-31 follow-up). */}
      <Stack.Screen name="Customers" component={CustomersScreen} options={{ title: 'Customers' }} />
      <Stack.Screen name="CustomerDetail" component={CustomerDetailScreen} options={{ title: 'Customer' }} />
      <Stack.Screen name="CustomerForm" component={CustomerFormScreen} options={{ title: 'Add Customer' }} />
    </Stack.Navigator>
  );
}

// ─── Florist/Prep Stack (Florist/Prep Staff — Production queue + the
// order detail it links to; no POS/Checkout/Orders-inbox/Inventory/
// Expenses, per the approved florist permission boundary) ──
function FloristStack() {
  return (
    <Stack.Navigator screenOptions={stackScreenOptions}>
      <Stack.Screen name="ProductionQueue" component={ProductionQueueScreen} options={{ title: 'Production Queue' }} />
      <Stack.Screen name="StockOverview" component={StockOverviewScreen} options={{ title: 'Stock' }} />
      <Stack.Screen name="StockThrownAway" component={StockThrownAwayScreen} options={{ title: 'Threw away' }} />
      <Stack.Screen name="StockVariantHistory" component={StockVariantHistoryScreen} options={{ title: 'History' }} />
      <Stack.Screen name="CompletedTasks" component={CompletedTasksScreen} options={{ title: 'Completed Tasks' }} />
      <Stack.Screen name="SaleDetail" component={SaleDetailScreen} options={{ title: 'Sale Details' }} />
    </Stack.Navigator>
  );
}

// ─── Pickups Stack (Owner/Manager) ──────────────────────
function PickupsStack() {
  return (
    <Stack.Navigator screenOptions={stackScreenOptions}>
      <Stack.Screen name="PickupOrdersList" component={PickupOrdersScreen} options={{ title: 'Pickup Orders' }} />
      <Stack.Screen name="SaleDetail" component={SaleDetailScreen} options={{ title: 'Sale Details' }} />
      <Stack.Screen name="RefundSale" component={RefundSaleScreen} options={{ title: 'Refund' }} />
      <Stack.Screen name="AddPayment" component={AddPaymentScreen} options={{ title: 'Record Payment' }} />
      <Stack.Screen name="DeliveryDetail" component={DeliveryDetailScreen} options={{ title: 'Delivery' }} />
      <Stack.Screen name="LiveDeliveryMap" component={LiveDeliveryMapScreen} options={{ title: 'Live Tracking' }} />
    </Stack.Navigator>
  );
}

// ─── More Stack (Owner/Manager — Customers, Locations, Staff, Settings) ──
function MoreStack() {
  return (
    <Stack.Navigator screenOptions={stackScreenOptions}>
      <Stack.Screen name="MoreHome" component={MoreScreen} options={{ title: 'More' }} />
      <Stack.Screen name="Customers" component={CustomersScreen} options={{ title: 'Customers' }} />
      <Stack.Screen name="CustomerDetail" component={CustomerDetailScreen} options={{ title: 'Customer' }} />
      <Stack.Screen
        name="CustomerForm"
        component={CustomerFormScreen}
        options={({ route }) => ({ title: route.params?.customer ? 'Edit Customer' : 'New Customer', presentation: 'modal' })}
      />
      <Stack.Screen name="CustomerCreditRecords" component={CustomerCreditRecordsScreen} options={{ title: 'Credit Records' }} />
      <Stack.Screen name="Locations" component={LocationsScreen} options={{ title: 'Locations' }} />
      <Stack.Screen name="LocationDetail" component={LocationDetailScreen} options={{ title: 'Location Details' }} />
      <Stack.Screen
        name="LocationForm"
        component={LocationFormScreen}
        options={({ route }) => ({ title: route.params?.location ? 'Edit Location' : 'New Location', presentation: 'modal' })}
      />
      <Stack.Screen name="Staff" component={UsersScreen} options={{ title: 'Staff' }} />
      <Stack.Screen
        name="UserForm"
        component={UserFormScreen}
        options={({ route }) => ({ title: route.params?.user ? 'Edit Staff' : 'Add Staff', presentation: 'modal' })}
      />
      <Stack.Screen name="AddHelper" component={AddHelperScreen} options={{ title: 'Add helper' }} />
      <Stack.Screen name="HelperJoinQR" component={HelperJoinQRScreen} options={{ title: 'Join code' }} />
      <Stack.Screen name="Settlements" component={SettlementsScreen} options={{ title: 'Settlements' }} />
      <Stack.Screen name="CashRegister" component={CashRegisterScreen} options={{ title: 'Cash Register' }} />
      <Stack.Screen name="Expenses" component={ExpensesScreen} options={{ title: 'Expenses' }} />
      <Stack.Screen name="ExpenseItem" component={ExpenseItemScreen} options={{ title: 'Expense item' }} />
      <Stack.Screen name="ShoppingMoneyBack" component={ShoppingMoneyBackScreen} options={{ title: 'Shopping money' }} />
      <Stack.Screen name="RiderKm" component={RiderKmScreen} options={({ route }) => ({ title: route.params?.name ? `${route.params.name} · Km` : 'Km account' })} />
      <Stack.Screen name="RiderKmList" component={RiderKmListScreen} options={{ title: 'Rider km' }} />
      <Stack.Screen name="ShoppingMoneyHistory" component={ShoppingMoneyHistoryScreen} options={{ title: 'Shopping money history' }} />
      <Stack.Screen name="ExpenseItems" component={ExpenseItemsScreen} options={{ title: 'Expense items' }} />
      <Stack.Screen name="SortExpenses" component={SortExpensesScreen} options={{ title: 'Sort older entries' }} />
      <Stack.Screen name="Settings" component={SettingsScreen} options={{ title: 'Settings' }} />
      <Stack.Screen name="PasteWords" component={PasteWordsScreen} options={{ title: 'WhatsApp order words' }} />
      <Stack.Screen name="QuickSaleTiles" component={QuickSaleTilesScreen} options={{ title: 'Quick sale buttons' }} />
      <Stack.Screen name="GallerySettings" component={GallerySettingsScreen} options={{ title: 'Gallery' }} />
      <Stack.Screen name="ShiftPassSettings" component={ShiftPassSettingsScreen} options={{ title: 'Shift pass' }} />
      <Stack.Screen name="BillSettings" component={BillSettingsScreen} options={{ title: 'Bill and GST' }} />
      <Stack.Screen name="ReminderSettings" component={ReminderSettingsScreen} options={{ title: 'Customer reminders' }} />
      <Stack.Screen name="DataManagement" component={DataManagementScreen} options={{ title: 'Data Management' }} />
      <Stack.Screen name="SaleDetail" component={SaleDetailScreen} options={{ title: 'Sale Details' }} />
      <Stack.Screen name="RefundSale" component={RefundSaleScreen} options={{ title: 'Refund' }} />
      <Stack.Screen name="AddPayment" component={AddPaymentScreen} options={{ title: 'Record Payment' }} />
      <Stack.Screen name="DeliveryDetail" component={DeliveryDetailScreen} options={{ title: 'Delivery' }} />
      <Stack.Screen name="RecurringOrders" component={RecurringOrdersScreen} options={{ title: 'Recurring Orders' }} />
      <Stack.Screen name="AddRecurringOrder" component={AddRecurringOrderScreen} options={{ title: 'New Recurring Order' }} />
      <Stack.Screen name="RecurringOrderDetail" component={AddRecurringOrderScreen} options={{ title: 'Edit Recurring Order' }} />
      {/* Attendance sub-screens */}
      <Stack.Screen name="Attendance" component={AttendanceScreen} options={{ title: 'Attendance' }} />
      <Stack.Screen name="AttendanceHub" component={AttendanceHubScreen} options={{ title: 'Attendance & Payroll' }} />
      <Stack.Screen name="StaffAttendance" component={StaffAttendanceScreen} options={{ title: 'Staff Today' }} />
      <Stack.Screen name="AttendanceReport" component={AttendanceReportScreen} options={{ title: 'Attendance Report' }} />
      <Stack.Screen name="SalaryAdvances" component={SalaryAdvancesScreen} options={{ title: 'Salary Advances' }} />
      <Stack.Screen name="ShiftManagement" component={ShiftManagementScreen} options={{ title: 'Shift Management' }} />
      <Stack.Screen name="SalaryManagement" component={SalaryManagementScreen} options={{ title: 'Salary Management' }} />
      <Stack.Screen name="PayAccount" component={PayAccountScreen} options={({ route }) => ({ title: route.params?.name ? `${route.params.name} · Pay` : 'Pay account' })} />
      <Stack.Screen name="LiveDeliveryMap" component={LiveDeliveryMapScreen} options={{ title: 'Live Tracking' }} />
      {/* Reports */}
      <Stack.Screen name="Reports" component={ReportsHubScreen} options={{ title: 'Reports' }} />
      <Stack.Screen name="SalesReport" component={SalesReportScreen} options={{ title: 'Sales Report' }} />
      <Stack.Screen name="InventoryReport" component={InventoryReportScreen} options={{ title: 'Inventory Report' }} />
      <Stack.Screen name="CustomerInsights" component={CustomerInsightsScreen} options={{ title: 'Customer Insights' }} />
      <Stack.Screen name="EmployeePerformance" component={EmployeePerformanceScreen} options={{ title: 'Employee Performance' }} />
      <Stack.Screen name="StaffSales" component={StaffSalesScreen} options={{ title: 'Staff sales' }} />
      <Stack.Screen name="StaffSalesPerson" component={StaffSalesPersonScreen} options={({ route }) => ({ title: route.params?.name || 'Sales' })} />
      {/* Owner's order book (owner only; the screen renders nothing for others) */}
      <Stack.Screen name="OwnerBook" component={OwnerBookScreen} options={{ title: 'Order book' }} />
      <Stack.Screen name="Accounting" component={AccountingScreen} options={{ title: 'Accounting' }} />
      {/* Old route: replaces itself with Accounting on the Spares tab */}
      <Stack.Screen name="SpareBills" component={SpareBillsScreen} options={{ title: 'Accounting' }} />
      <Stack.Screen name="HandBill" component={HandBillScreen} options={({ route }) => ({ title: route.params?.saleId ? 'Change paper bill' : 'Paper bill' })} />
      {/* Profile */}
      <Stack.Screen name="Profile" component={ProfileScreen} options={{ title: 'Profile' }} />
      <Stack.Screen name="MyPay" component={MyPayScreen} options={{ title: 'My pay' }} />
    </Stack.Navigator>
  );
}

// ─── Attendance Stack ───────────────────────────────────────
function AttendanceStack() {
  return (
    <Stack.Navigator screenOptions={stackScreenOptions}>
      <Stack.Screen name="AttendanceHome" component={AttendanceScreen} options={{ title: 'Attendance' }} />
      <Stack.Screen name="TeamAttendance" component={TeamAttendanceScreen} options={{ title: 'Team Attendance' }} />
      <Stack.Screen name="StaffAttendance" component={StaffAttendanceScreen} options={{ title: 'Staff Today' }} />
      <Stack.Screen name="AttendanceReport" component={AttendanceReportScreen} options={{ title: 'Attendance Report' }} />
      <Stack.Screen name="SalaryAdvances" component={SalaryAdvancesScreen} options={{ title: 'Salary Advances' }} />
      <Stack.Screen name="ShiftManagement" component={ShiftManagementScreen} options={{ title: 'Shift Management' }} />
      <Stack.Screen name="SalaryManagement" component={SalaryManagementScreen} options={{ title: 'Salary Management' }} />
      <Stack.Screen name="PayAccount" component={PayAccountScreen} options={({ route }) => ({ title: route.params?.name ? `${route.params.name} · Pay` : 'Pay account' })} />
      {/* Payroll's "Settle km first" opens the rider's km account. */}
      <Stack.Screen name="RiderKm" component={RiderKmScreen} options={({ route }) => ({ title: route.params?.name ? `${route.params.name} · Km` : 'Km account' })} />
      <Stack.Screen name="RiderKmList" component={RiderKmListScreen} options={{ title: 'Rider km' }} />
      <Stack.Screen name="LiveDeliveryMap" component={LiveDeliveryMapScreen} options={{ title: 'Live Tracking' }} />
    </Stack.Navigator>
  );
}

// ─── Delivery Partner Stack ─────────────────────────────────
function DeliveryPartnerStack() {
  return (
    <Stack.Navigator screenOptions={stackScreenOptions}>
      <Stack.Screen
        name="MyDeliveries"
        component={DeliveriesScreen}
        options={({ navigation }) => ({
          title: 'My Deliveries',
          headerRight: () => <HeaderActions navigation={navigation} />,
        })}
      />
      <Stack.Screen name="DeliveryDetail" component={DeliveryDetailScreen} options={{ title: 'Delivery' }} />
      <Stack.Screen name="Notifications" component={NotificationCenterScreen} options={{ title: 'Notifications' }} />
    </Stack.Navigator>
  );
}

// ─── Customer Orders Stack ──────────────────────────────────
function CustomerOrdersStack() {
  return (
    <Stack.Navigator screenOptions={stackScreenOptions}>
      <Stack.Screen
        name="MyOrders"
        component={CustomerOrdersScreen}
        options={({ navigation }) => ({
          title: 'My Orders',
          headerRight: () => <HeaderActions navigation={navigation} />,
        })}
      />
      <Stack.Screen name="Shop" component={CustomerShopScreen} options={{ title: 'Shop' }} />
      <Stack.Screen name="Notifications" component={NotificationCenterScreen} options={{ title: 'Notifications' }} />
      <Stack.Screen name="CustomerOrderDetail" component={SaleDetailScreen} options={{ title: 'Order Details' }} />
    </Stack.Navigator>
  );
}

// ─── Tab config per role ────────────────────────────────────
const TAB_ICONS = {
  Dashboard: { active: 'grid', inactive: 'grid-outline' },
  POS: { active: 'cart', inactive: 'cart-outline' },
  Orders: { active: 'clipboard', inactive: 'clipboard-outline' },
  EmployeeOrders: { active: 'file-tray-full', inactive: 'file-tray-full-outline' },
  Inventory: { active: 'leaf', inactive: 'leaf-outline' },
  Florist: { active: 'flower', inactive: 'flower-outline' },
  Deliveries: { active: 'bicycle', inactive: 'bicycle-outline' },
  MyOrders: { active: 'receipt', inactive: 'receipt-outline' },
  Shop: { active: 'storefront', inactive: 'storefront-outline' },
  Attendance: { active: 'time', inactive: 'time-outline' },
  More: { active: 'apps', inactive: 'apps-outline' },
  Profile: { active: 'person-circle', inactive: 'person-circle-outline' },
  Sell: { active: 'cart', inactive: 'cart-outline' },
  MySales: { active: 'receipt', inactive: 'receipt-outline' },
};

// ─── Helper app: two tabs only (spec §9) ────────────────────
// Kept apart from StaffTabs so none of the staff-wide hooks (geofence,
// delivery tracking, push-token registration) run for a helper: a helper
// token reaches only server/utils/helper-routes.js, and those hooks call
// other routes.
// Header "Lock": a helper's phone is their own, but it still gets put down.
// Locks to their personal PIN pad; the basket and screen stay as they were.
function HelperLockButton() {
  const { lock } = useAuth();
  return (
    <TouchableOpacity
      onPress={lock}
      style={{ flexDirection: 'row', alignItems: 'center', gap: 4, minHeight: 44, paddingHorizontal: Spacing.md, marginRight: Spacing.xs }}
      accessibilityRole="button"
      accessibilityLabel="Lock this phone"
    >
      <Ionicons name="lock-closed-outline" size={22} color={Colors.text} />
      <Text style={{ fontSize: FontSize.md, fontWeight: '600', color: Colors.text }}>Lock</Text>
    </TouchableOpacity>
  );
}

function HelperTabs() {
  const insets = useSafeAreaInsets();
  return (
    <Tab.Navigator
      screenOptions={({ route }) => ({
        tabBarIcon: ({ focused, color, size }) => {
          const icons = TAB_ICONS[route.name] || TAB_ICONS.Sell;
          return <Ionicons name={focused ? icons.active : icons.inactive} size={size} color={color} />;
        },
        tabBarActiveTintColor: Colors.primary,
        tabBarInactiveTintColor: Colors.textSecondary,
        tabBarLabelStyle: { fontSize: FontSize.sm, fontWeight: '700' },
        tabBarStyle: {
          backgroundColor: Colors.surface,
          borderTopColor: Colors.border,
          borderTopWidth: 1,
          paddingBottom: insets.bottom > 0 ? insets.bottom + 4 : 8,
          paddingTop: 8,
          height: insets.bottom > 0 ? 60 + insets.bottom : 70,
          elevation: 0,
          shadowOpacity: 0,
        },
        headerStyle: { backgroundColor: Colors.surface },
        headerTintColor: Colors.text,
        headerTitleStyle: { fontWeight: '600' },
        headerRight: () => <HelperLockButton />,
      })}
    >
      <Tab.Screen name="Sell" component={HelperSellScreen} options={{ title: 'Sell', tabBarLabel: 'Sell' }} />
      <Tab.Screen name="MySales" component={HelperMySalesScreen} options={{ title: 'My sales', tabBarLabel: 'My sales' }} />
    </Tab.Navigator>
  );
}

export default function MainNavigator() {
  const { user } = useAuth();
  if (user?.role === 'helper') return <HelperTabs />;
  return <StaffTabs />;
}

function StaffTabs() {
  const { user, locations, locked } = useAuth();
  const role = user?.role;
  const isExpoGo = Constants.appOwnership === 'expo';
  const insets = useSafeAreaInsets();

  // Auto clock-in while the app is open (phone app only; the web hook returns nothing).
  // Roles come from canAutoClockIn: never owner, counter staff, customer or helper.
  // Off while the PIN lock is up: this navigator stays mounted under the lock screen
  // with the last person, who must not be asked or clocked in for whoever is unlocking.
  const geofence = useGeofence({
    user,
    locations: locations || [],
    enabled: !isExpoGo && !!user && canAutoClockIn(user.role) && !locked,
  });
  const clockInNotice = geofence?.notice;

  // Rider location sharing: starts only when the rider taps "Share my location" on
  // My Deliveries (RiderSharingCard, fed by the provider below). Called once here so
  // it stops when this navigator unmounts (sign-out or a PIN switch to someone else).
  const riderSharing = useDeliveryTracking({
    user,
    enabled: !isExpoGo && !!user && user.role === 'delivery_partner',
  });
  const riderNotice = riderSharing?.notice;

  return (
    <RiderSharingProvider value={riderSharing}>
    <Tab.Navigator
      screenOptions={({ route }) => ({
        tabBarIcon: ({ focused, color, size }) => {
          const icons = TAB_ICONS[route.name] || TAB_ICONS.Profile;
          return (
            <Ionicons
              name={focused ? icons.active : icons.inactive}
              size={size}
              color={color}
            />
          );
        },
        tabBarActiveTintColor: Colors.primary,
        tabBarInactiveTintColor: Colors.textLight,
        tabBarLabelStyle: { fontSize: FontSize.sm, fontWeight: '700' },
        tabBarStyle: {
          backgroundColor: Colors.surface,
          borderTopColor: Colors.border,
          borderTopWidth: 1,
          paddingBottom: insets.bottom > 0 ? insets.bottom + 4 : 8,
          paddingTop: 8,
          height: insets.bottom > 0 ? 60 + insets.bottom : 70,
          elevation: 0, // premium flat look
          shadowOpacity: 0,
        },
        headerShown: false,
      })}
    >
      <Tab.Screen
        name="Dashboard"
        component={DashboardStack}
        options={{ tabBarLabel: 'Home' }}
      />

      {/* POS tab — Owner, Manager, Employee, Counter Staff */}
      {(role === 'owner' || role === 'manager' || role === 'employee' || role === 'counter_staff') && (
        <Tab.Screen
          name="POS"
          component={POSStack}
          options={{ tabBarLabel: 'POS' }}
          listeners={({ navigation, route }) => ({
            tabPress: () => {
              goToTabRoot(navigation, route, 'POS', 'QuickCheckout');
            },
          })}
        />
      )}

      {/* Orders tab — Owner, Manager (combines Sales, Deliveries, Pickups) */}
      {(role === 'owner' || role === 'manager') && (
        <Tab.Screen
          name="Orders"
          component={OrdersStack}
          options={{ tabBarLabel: 'Orders' }}
          listeners={({ navigation, route }) => ({
            tabPress: () => {
              goToTabRoot(navigation, route, 'Orders', 'OrdersHub');
            },
          })}
        />
      )}

      {/* Orders tab — Employee, Counter Staff (Orders Inbox + Log Order only, spec §5) */}
      {(role === 'employee' || role === 'counter_staff') && (
        <Tab.Screen
          name="EmployeeOrders"
          component={EmployeeOrdersStack}
          options={{ tabBarLabel: 'Orders' }}
          listeners={({ navigation, route }) => ({
            tabPress: () => {
              goToTabRoot(navigation, route, 'EmployeeOrders', 'OrdersInbox');
            },
          })}
        />
      )}

      {/* Owner, Manager, Employee, and Counter Staff see Inventory tab */}
      {(role === 'owner' || role === 'manager' || role === 'employee' || role === 'counter_staff') && (
        <Tab.Screen
          name="Inventory"
          component={InventoryStack}
          options={{ tabBarLabel: 'Inventory' }}
          listeners={({ navigation, route }) => ({
            tabPress: () => {
              goToTabRoot(navigation, route, 'Inventory', 'StockOverview');
            },
          })}
        />
      )}

      {/* Production tab — Florist/Prep Staff only */}
      {role === 'florist_staff' && (
        <Tab.Screen
          name="Florist"
          component={FloristStack}
          options={{ tabBarLabel: 'Production' }}
          listeners={({ navigation, route }) => ({
            tabPress: () => {
              goToTabRoot(navigation, route, 'Florist', 'ProductionQueue');
            },
          })}
        />
      )}

      {/* Deliveries tab — Delivery Partner */}
      {role === 'delivery_partner' && (
        <Tab.Screen
          name="Deliveries"
          component={DeliveryPartnerStack}
          options={{ tabBarLabel: 'Deliveries' }}
        />
      )}

      {/* Attendance tab — Employee, Counter Staff, Florist/Prep Staff & Delivery Partner (owner/manager access from More) */}
      {(role === 'employee' || role === 'counter_staff' || role === 'florist_staff' || role === 'delivery_partner') && (
        <Tab.Screen
          name="Attendance"
          component={AttendanceStack}
          options={{ tabBarLabel: 'Attendance' }}
        />
      )}

      {/* Shop tab — Customer */}
      {role === 'customer' && (
        <Tab.Screen
          name="Shop"
          component={CustomerShopScreen}
          options={{ tabBarLabel: 'Shop' }}
        />
      )}

      {/* My Orders tab — Customer */}
      {role === 'customer' && (
        <Tab.Screen
          name="MyOrders"
          component={CustomerOrdersStack}
          options={{ tabBarLabel: 'My Orders' }}
        />
      )}

      {/* More tab — Owner and Manager (includes Attendance, Customers, Staff, etc.) */}
      {(role === 'owner' || role === 'manager') && (
        <Tab.Screen
          name="More"
          component={MoreStack}
          options={{ tabBarLabel: 'More' }}
          listeners={({ navigation, route }) => ({
            tabPress: () => {
              goToTabRoot(navigation, route, 'More', 'MoreHome');
            },
          })}
        />
      )}

      {/* Profile tab — only for roles that don't have it in More */}
      {(role !== 'owner' && role !== 'manager') && (
        <Tab.Screen
          name="Profile"
          component={ProfileStack}
          options={{ tabBarLabel: 'Profile' }}
        />
      )}
    </Tab.Navigator>
    {clockInNotice && (
      <LocationNoticeSheet
        visible={clockInNotice.visible && !locked}
        kind="clockIn"
        onContinue={clockInNotice.onContinue}
        onNotNow={clockInNotice.onNotNow}
      />
    )}
    {riderNotice && (
      <LocationNoticeSheet
        visible={riderNotice.visible}
        kind="rider"
        onContinue={riderNotice.onContinue}
        onNotNow={riderNotice.onNotNow}
      />
    )}
    </RiderSharingProvider>
  );
}
