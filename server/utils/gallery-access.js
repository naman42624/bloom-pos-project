// Role lists for the photo gallery. Exported once, used by every gallery route.
const GALLERY_BROWSE = ['owner', 'manager', 'employee', 'counter_staff', 'florist_staff'];
// Show customer, share, links, upload, price guide, use in an order.
const GALLERY_SELL = ['owner', 'manager', 'employee', 'counter_staff'];
// Tag, group, price guide edit, archive, near-duplicate choices, switch off any link.
const GALLERY_EDIT = ['owner', 'manager'];

function canSeePrice(role) {
  return GALLERY_SELL.includes(role);
}

module.exports = { GALLERY_BROWSE, GALLERY_SELL, GALLERY_EDIT, canSeePrice };
