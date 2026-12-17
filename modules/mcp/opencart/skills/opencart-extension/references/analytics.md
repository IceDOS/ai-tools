# Analytics extensions

Read with extension.md; everything there applies here too.

An analytics extension puts a tracking snippet into the head of every storefront page. Before writing one, check whether the stock **Google Analytics** extension is enough: it prints whatever code is pasted into it, per store, and covers most tags as they are. Write an extension only when the snippet needs data from the page, such as a purchase event carrying the order's lines.

## The contract

**`index(): string`** in the catalog controller `extension/analytics/{name}`. `common/header` calls it for every enabled analytics extension and prints the returned HTML just before `</head>`. Both the default theme and Journal do that.

- **Return the HTML; never set output.** An empty string prints nothing.
- **Values going into JavaScript go through `json_encode()`.** A measurement ID or a product name with a quote in it otherwise breaks every page.
- **It runs on every page**, so it reads config and the request, never the database, unless it is building a page-specific event.

## Settings are per store

This is the one type whose settings belong to a store:

- **The list page** shows one row per store and links to the settings page with `&store_id=`.
- **The settings page:**
  - Reads `store_id` from the URL and keeps it in the form's action.
  - Saves with `editSetting('analytics_{name}', $this->request->post, $store_id)`.
  - Reads each value back with `getSettingValue($key, $store_id)` rather than `config->get()`, which only holds the admin's own store.
- **The catalog side** reads `config->get()` as usual: it already holds the current store's values.

`analytics_{name}_status` is the only key core reads.

## Page-specific events

- **Product, category and cart data** come from an event on the page's controller or view. The handler adds the data to the page, and the snippet in `<head>` reads it.
- **A purchase** needs the order ID, but `checkout/success` unsets `session.order_id` on its first line. Read it in an event on `catalog/controller/checkout/success/before`, which runs before that, and keep it for the snippet.
- **Order amounts** come from `getOrder()` and `getOrderProducts()`, converted with the order's own `currency_code` and `currency_value`, never from the cart, which is already empty.

## Consent

Tags that set cookies wait for the visitor's consent when the store has a consent banner. Load the snippet through the banner's own hook rather than adding a second consent check.
