// Customers can create their own account only on the web. The Android/iOS
// app is for shop staff; an app that lets people sign up must also let them
// delete their account (Google Play rule), and staff accounts are made by
// the owner. Customers keep the web sign-up and every ordering link.
export function canSelfSignUp(os) {
  return os === 'web';
}
