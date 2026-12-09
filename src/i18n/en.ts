/**
 * English message catalog (source of truth for the message shape).
 *
 * `Messages` is `typeof en`, so `ar.ts` is compile-time checked for parity:
 * every key here must exist in Arabic with a string value. UI components
 * consume the catalog through `useI18n().t` — no hard-coded UI text.
 */

/** Supported UI languages. `dir` is derived from this in the provider. */
export type Lang = 'en' | 'ar'

export const en = {
  app: {
    name: 'Barhomnz',
    tagline: 'POS & Storage',
  },
  nav: {
    pos: 'POS Checkout',
    inventory: 'Inventory & Storage',
    purchases: 'Purchases',
    suppliers: 'Suppliers',
    reports: 'Reports',
    settings: 'Settings',
    collapse: 'Collapse sidebar',
    expand: 'Expand sidebar',
  },
  topbar: {
    searchPlaceholder: 'Search products or SKU…',
    barcode: 'Barcode',
    barcodeSoon: 'Barcode scanning is planned for v2',
    shiftClosed: 'Shift closed',
    shiftOpen: 'Shift open',
    openShift: 'Open shift',
    closeShift: 'Close shift',
    shiftHint: 'Opening and closing shifts arrives with the shifts module',
    langToggle: 'العربية',
    langToggleLabel: 'Switch language',
    ownerInitials: 'BH',
    ownerMenu: 'Owner account',
  },
  stock: {
    inStock: 'In stock',
    lowStock: 'Low stock',
    outOfStock: 'Out of stock',
  },
  pos: {
    title: 'Point of sale',
    categories: 'Categories',
    allCategories: 'All',
    noProducts: 'No products yet.',
    noProductsHint: 'Add products in Inventory to start selling.',
    noResults: 'No products match this search.',
    onHand: 'On hand',
    add: 'Add to ticket',
  },
  ticket: {
    title: 'Ticket',
    empty: 'The ticket is empty.',
    emptyHint: 'Pick a product to begin.',
    items: 'items',
    qty: 'Qty',
    increment: 'Increase quantity',
    decrement: 'Decrease quantity',
    remove: 'Remove',
    clear: 'Clear',
    subtotal: 'Subtotal',
    discount: 'Discount',
    total: 'Total',
    checkout: 'Checkout',
    checkoutSoon: 'Checkout opens once payments land in a later release',
  },
  units: {
    piece: 'pc',
    box: 'box',
    set: 'set',
  },
  comingSoon: 'Coming soon',
  comingSoonHint: 'This screen is on the way.',
}

/** Message catalog shape shared by every language. */
export type Messages = typeof en
