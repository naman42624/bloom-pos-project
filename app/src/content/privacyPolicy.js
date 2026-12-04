// Text of the public privacy page (/privacy). Every statement here was checked
// against the code; if the app starts collecting something new, change this too.
export const PRIVACY_POLICY = {
  title: 'Privacy',
  updated: '2026-12-04',
  publisher: 'Naman SAS POS Solutions',
  contactEmail: 'naman.b956@gmail.com',
  sections: [
    {
      id: 'who',
      heading: 'Who we are',
      paragraphs: [
        'Flower point POS is a work app for the staff of a flower shop: counter staff, florists, riders, managers and the owner. It is run by Naman SAS POS Solutions.',
        'The app is mainly for the shop\'s own team. A customer who has an account with the shop (made on the shop\'s website) can also sign in to the phone app to browse the shop and see their own orders.',
      ],
    },
    {
      id: 'what',
      heading: 'What the app collects',
      paragraphs: ['About the people who work in the shop:'],
      bullets: [
        'Name, phone number and employee code.',
        'Your PIN. We keep only a scrambled version of it, never the PIN itself.',
        'The times you clock in and out.',
        'Your location, only in the two cases described under "Location" below.',
        'The phone\'s notification address (a token), so the shop can send you notifications.',
        'Photos you take or pick: photos on orders, delivery proof photos, receipt photos on expenses, product photos and the bike meter photo a rider takes. The app asks to use the camera or your photos only when you tap to add a photo or to scan.',
        'The camera, when staff tap Scan to read a flower label. The picture is read on the phone and is not saved or sent.',
        'Voice notes you record on orders. The app asks to use the microphone only when you tap to record.',
      ],
      afterParagraphs: [
        'About the shop\'s customers: staff type in customer names, phone numbers, email addresses (optional), delivery addresses, order details, card messages and amounts owed. This is the shop\'s own business record.',
        'A customer account holds the customer\'s name, phone number, email address if given, addresses and their orders.',
        'Customers who send an order through the shop\'s order link (a web page) give their name, phone number, address and any payment reference they choose to add.',
      ],
    },
    {
      id: 'why',
      heading: 'Why we use it',
      paragraphs: [
        'Only to run the shop: to sign you in, take and prepare orders, plan and show deliveries, record attendance and pay, keep sales and bills, and send you notifications about your work.',
        'We do not use your information for advertising. We do not sell it.',
      ],
    },
    {
      id: 'location',
      heading: 'Location',
      paragraphs: [
        'For automatic clock-in, the app uses your location only while the app is open.',
        'Clock-in: if you choose Continue on the notice, the app checks your position while it is open to see whether you are at the shop. When you arrive at or leave the shop, that event and your position at that moment are sent and saved with your attendance.',
        'Riders: when a rider taps "Share my location" and then "Start sharing", the app sends the rider\'s position, speed and direction to the shop about every 30 seconds while you move, so the shop can see the delivery on a map. While sharing is on, your location keeps being sent even if you switch to another app or close this one, until you tap Stop, sign out, or have no deliveries left. A notification stays on your phone the whole time.',
        'You can turn location off at any time in your phone\'s settings.',
      ],
    },
    {
      id: 'shared',
      heading: 'Who sees it',
      paragraphs: [
        'Your information goes to the shop\'s own server, which is run by Naman SAS POS Solutions. People in the shop see what their role allows: for example the owner and managers can see attendance and a rider\'s live position.',
        'Notifications are delivered through Expo\'s notification service and Google\'s Firebase Cloud Messaging, which receive the phone\'s notification address and the message text. Maps on the phone are shown by Google Maps.',
        'We do not sell your information and we do not share it for advertising. We do not use analytics or crash-report tools, and the app does not read your contacts, call history or messages.',
      ],
    },
    {
      id: 'kept',
      heading: 'How long we keep it',
      paragraphs: [
        'We keep it for as long as the shop uses the app. Nothing is deleted automatically today, except the notification address, which is removed when you sign out.',
      ],
    },
    {
      id: 'security',
      heading: 'How we protect it',
      paragraphs: [
        'Everything the app sends travels over an encrypted (HTTPS) connection. On a phone, your sign-in is kept in the phone\'s secure storage. PINs are stored scrambled. We do not collect your phone\'s battery level.',
      ],
    },
    {
      id: 'delete',
      heading: 'Delete your account or data',
      paragraphs: [
        'You can ask us to delete your personal details. Email naman.b956@gmail.com, or ask the shop owner to send the request. Say which shop you work for or buy from, and your name.',
        'We do this by hand, on request. We will delete or remove your personal details within 30 days.',
        'Sales and bills the shop must keep by law may be kept, without your name where possible.',
      ],
    },
    {
      id: 'children',
      heading: 'Children',
      paragraphs: [
        'The app is for adults (the shop\'s staff and its customers). It is not for children, and we do not knowingly collect information from them.',
      ],
    },
    {
      id: 'changes',
      heading: 'Changes to this page',
      paragraphs: [
        'If we change what the app collects, we will change this page and the "Last updated" date.',
      ],
    },
    {
      id: 'contact',
      heading: 'Contact',
      paragraphs: [
        'Questions or requests: Naman SAS POS Solutions, naman.b956@gmail.com.',
      ],
    },
  ],
};

// Only /privacy and /privacy/ (nothing deeper, nothing that merely starts with it).
export function isPrivacyPath(pathname) {
  return typeof pathname === 'string' && /^\/privacy\/?$/.test(pathname);
}
