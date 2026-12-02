import { createNavigationContainerRef, CommonActions, StackActions } from '@react-navigation/native';
import { openPlan } from '../utils/notificationTarget';

// The signed-in app's navigation, for things outside its screens (the urgent
// banner, push taps). RootNavigator attaches it.
export const navigationRef = createNavigationContainerRef();

// Goes to a notificationTarget. Nothing already open is closed or reset, so a
// half-typed order stays under the new screen. Returns false if it couldn't.
export function openTarget(target) {
  if (!target || !navigationRef.isReady()) return false;
  const plan = openPlan(navigationRef.getRootState(), target);
  if (!plan) return false;
  if (plan.nested) {
    navigationRef.dispatch(CommonActions.navigate(target.tab, { screen: target.screen, params: target.params, initial: false }));
    return true;
  }
  navigationRef.dispatch(CommonActions.navigate(target.tab));
  if (plan.push) navigationRef.dispatch({ ...StackActions.push(target.screen, target.params), target: plan.push });
  return true;
}
