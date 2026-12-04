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
        'The app is for the shop\'s own team. Customers do not sign in to the phone app.',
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
        'Photos you take or pick: photos on orders, delivery proof photos, receipt photos on expenses, product photos and the bike meter photo a rider takes. The app asks to use the camera or your photos only when you tap to add one.',
        'Voice notes you record on orders. The app asks to use the microphone only when you tap to record.',
        'What staff type in about the shop\'s customers: name, phone number, delivery addresses, order details, card messages and amounts owed. This is the shop\'s own business record.',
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
        'The app uses your location only while the app is open. It never asks for location in the background.',
        'Clock-in: if you choose Continue on the notice, the app checks your position while it is open to see whether you are at the shop. When you arrive at or leave the shop, that event and your position at that moment are sent and saved with your attendance.',
        'Riders: when a rider taps "Share my location" and then "Start sharing", the app sends the rider\'s position, speed and direction to the shop about every 30 seconds while you move, so the shop can see the delivery on a map. A notification stays on the rider\'s phone while sharing is on. Tap Stop to end it. Sharing also stops when the rider signs out or has no deliveries left.',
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
        'We keep it for as long as the shop uses the app. Nothing is deleted automatically today.',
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
        'You can ask us to delete your account and the data tied to it. Email naman.b956@gmail.com from the address or phone number the shop has for you, or ask the shop owner to send the request. Say which shop you work for and your name. We will delete it within 30 days.',
        'What we delete: your sign-in, your PIN, your location records, your notification address, and your name and contact details from the staff list.',
        'What we may need to keep: sales, bills and payment records the shop must keep by law. These stay without your personal details where we can remove them.',
      ],
    },
    {
      id: 'children',
      heading: 'Children',
      paragraphs: [
        'The app is for adults who work in the shop. It is not for children, and we do not knowingly collect information from them.',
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
