// A Quick Checkout item line made from a gallery design. The price is left
// empty on purpose: staff type the quote, and the existing price check asks
// for it. blankLine is passed in so this file stays free of other imports.
export const galleryLine = (blankLine, { id, code, type_name }) => ({
  ...blankLine(),
  name: [type_name, code].filter(Boolean).join(' '),
  price: '',
  gallery_design_id: id,
});
