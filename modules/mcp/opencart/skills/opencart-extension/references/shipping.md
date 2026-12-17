# Shipping extensions

Read with extension.md; everything there applies here too.

A shipping extension answers one question: given this cart and this address, which options can the customer pick, and what do they cost? Core does everything else: it shows the options, adds the cost and its tax to the totals, stores the choice on the order and shows it on the invoice. Write `getQuote()` and a settings page; anything more needs a reason.

## The contract

**`getQuote(array $address): array`** in the catalog model `extension/shipping/{name}`. Core calls it for every installed shipping extension whose `shipping_{name}_status` is set, from three places:

- the checkout's shipping step
- the cart's *Estimate shipping & taxes* box
- the admin order editor, through `api/shipping`

The cart estimate's address holds only `country_id`, `zone_id` and `postcode`; the name, company, street and city are empty strings. A quote that needs more returns its options without it, or an `error`, never a PHP notice.

Return `[]` when the method does not apply. Otherwise:

```php
return [
    'code'       => 'example',
    'title'      => $this->language->get('text_title'),
    'quote'      => [
        'standard' => [
            'code'         => 'example.standard',
            'title'        => $this->language->get('text_standard'),
            'cost'         => $cost,
            'tax_class_id' => (int)$this->config->get('shipping_example_tax_class_id'),
            'text'         => $this->currency->format($this->tax->calculate($cost, (int)$this->config->get('shipping_example_tax_class_id'), $this->config->get('config_tax')), $this->session->data['currency']),
        ],
    ],
    'sort_order' => (int)$this->config->get('shipping_example_sort_order'),
    'error'      => false,
];
```

- **Each option's `code` is `{name}.{key}`**, and `{key}` is its key in `quote`. Core splits the code the customer posts on the dot and looks the option up by those two parts, so a mismatch makes the option impossible to pick.
- **`cost` is in the store's default currency and excludes tax.** Core converts and taxes it. `text` is only the label next to the radio button: build it exactly as above, or the label and the total will disagree.
- **`error`** replaces the options with a red message. Use it only when the customer can act on it, such as "enter a postcode". A method that simply does not serve this address returns `[]`.
- **One extension can offer several options**, such as stock `weight` with one option per geo zone. Two services from the same carrier are two options, not two extensions.

## What core does with the choice

The chosen option is copied whole into `session.shipping_method`. `total/shipping` adds its `cost`, plus the tax on its `tax_class_id`, to the order totals. `addOrder()` stores its `title` as `oc_order.shipping_method` and its `code` as `oc_order.shipping_code`.

- **Later code finds its orders by `shipping_code LIKE '{name}.%'`.** Never match on the title, which is translated and editable.
- **Extra data for the order**, such as a chosen locker or a pickup point, goes in the extension's own table keyed by `order_id`. Write it from an event on `catalog/model/checkout/order/addOrder/after`, where `$output` is the new order ID. Extra keys in the quote reach the session but never the order.
- **Never charge shipping any other way.** A total extension or an edited title that carries the price breaks the tax, the invoice and every report.

## Settings

Use the stock names; they are the ones a store owner knows from Flat Rate and Weight Based:

| Key | Meaning |
|---|---|
| `shipping_{name}_status` | core calls `getQuote()` only when set |
| `shipping_{name}_sort_order` | the order of the methods at checkout |
| `shipping_{name}_geo_zone_id` | 0 is everywhere |
| `shipping_{name}_tax_class_id` | the tax class the cost is taxed by |
| `shipping_{name}_cost` | a fixed price, when there is one |

Add others only when the method needs them, such as a free-shipping threshold or a rate table.

## The building blocks core already has

- **The geo zone check** is the query stock `flat` runs against `zone_to_geo_zone`, with `zone_id = 0` matching the whole country. Copy it and don't invent a country list setting.
- **The cart:**
  - `$this->cart->getWeight()` is in the store's default weight class; convert it with `$this->weight->convert($weight, $this->config->get('config_weight_class_id'), $class_id)` when the rates use another unit.
  - `getSubTotal()` is the subtotal before tax.
  - `getProducts()` gives the lines, with their dimensions and `shipping` flags.
  - `hasShipping()` is already checked: core never asks for a quote when no product needs shipping.
- **Names and titles come from the language file.** A setting holds a name only when the store must be able to edit it, and then as a per-language array (extension.md §7).
- **A carrier's live price:** call its API inside `getQuote()` with a short timeout. Cache the answer per cart and address in the session, because checkout asks for quotes several times. On failure, return an `error` or `[]`, and log; never throw.
