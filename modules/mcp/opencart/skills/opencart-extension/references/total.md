# Total extensions

Read with extension.md; everything there applies here too.

A total extension adds a line to an order's totals: a fee, a discount or a charge. Core runs every enabled total in turn to build the list shown under the cart and at checkout. It saves that list on the order and prints it on the order page and the invoice. Write `getTotal()`. Add `confirm()` only when the line uses something up, and a catalog controller only when the customer types something in.

## The contract

**`getTotal(array $total): void`** in the catalog model `extension/total/{name}`. `$total` holds three references:

- `totals`: the lines so far
- `taxes`: the tax per `tax_rate_id`
- `total`: the running total

Core wraps them in an array because a model is called through a proxy that can't pass a reference. So write through the keys and never assign `$total` itself.

```php
public function getTotal(array $total): void
{
    $value = (float)$this->config->get('total_example_fee');
    $tax_class_id = (int)$this->config->get('total_example_tax_class_id');

    if ($value <= 0) {
        return;
    }

    $this->load->language('extension/total/example');

    $total['totals'][] = [
        'code'       => 'example',
        'title'      => $this->language->get('text_example'),
        'value'      => $value,
        'sort_order' => (int)$this->config->get('total_example_sort_order'),
    ];

    foreach ($this->tax->getRates($value, $tax_class_id) as $tax_rate) {
        $total['taxes'][$tax_rate['tax_rate_id']] = ($total['taxes'][$tax_rate['tax_rate_id']] ?? 0) + $tax_rate['amount'];
    }

    $total['total'] += $value;
}
```

- **Core runs the totals in `total_{name}_sort_order` order.** Each one sees the lines, taxes and running total of the ones before it.
  - `tax` turns `taxes` into one line per rate, so whatever adds or removes tax sorts before it.
  - `total` writes the final line from the running total, so it is last.
  - HomePraktika's order: `sub_total` 1, `reward` 2, `shipping` 3, `coupon` 4, `tax` 5, `credit` 7, `voucher` 8, `total` 9. Check the store's own before choosing a default.
- **`value` is in the store's default currency and excludes tax**, like `sub_total`; the cart converts it for display. A discount is negative.
- **A line's `code` is the extension's own code.** When an order moves into or out of a processing status, `addOrderHistory()` loads `extension/total/{code}` for every saved line. A line under another code, or a total extension whose files were deleted while its orders can still change status, makes that a fatal "Could not load model".
- **The title comes from the language file**, loaded inside `getTotal()`. It is a setting only when the store must edit it, and then a per-language array (extension.md §7).

## It runs everywhere, often

`getTotal()` runs from all of these, many times per page view:

- the cart page
- the header's mini cart
- the checkout's payment step, to get the total each payment's `getMethod()` is given
- the confirm step, which saves the lines on the order
- the admin order editor, through the catalog API
- Journal's quick checkout, from its own model

So it is a pure calculation:

- **No writes, no outside calls, no session changes.** Redemption belongs in `confirm()`.
- **Read the cart through `$this->cart`, the customer through `$this->customer`, and the choices from the session.** Those are `session.payment_method['code']` and `session.shipping_method['code']`, and each is absent until the customer picks, hence `?? ''`. In the admin editor these come from the API's session, so reading a cookie or the request would give the admin's values instead of the order's.
- **A fee or discount for one payment or shipping method** checks that code, as the house `opencart-cod-fee` does. Compare a shipping code by the part before the dot.

## Tax

Choose the line's shape on purpose; each puts the line in a different place in the list:

| Line | `value` | Taxes | Sort |
|---|---|---|---|
| A fee taxed like the order (stock `handling`, `opencart-cod-fee`) | net, positive | add the fee's tax to `$total['taxes']`, as above | before `tax` |
| A discount that lowers the taxable price (stock `coupon`) | net, negative | for each product it applies to, subtract `getRates($discount, $product['tax_class_id'])` from `$total['taxes']` | before `tax` |
| A discount off the amount payable, leaving the VAT as it is (stock `credit`, `voucher`) | gross, negative | untouched | after `tax` |

- **Never mix the shapes.** A gross discount sorted before `tax` without taking its tax out leaves the VAT lines on the undiscounted price, so the invoice overstates the VAT.
- **The cart has the net and the gross figure.** `$this->cart->getSubTotal()` is the products before tax and `$this->cart->getTotal()` is after tax: take the one that matches the shape.
- **Cap a discount at the running total**, as the coupon does. The `total` line clamps at 0, but the tax lines don't.

## Settings

| Key | Meaning |
|---|---|
| `total_{name}_status` | core runs `getTotal()` only when set |
| `total_{name}_sort_order` | its place in the list; `install()` writes a default that fits the line's shape |

Add others only when the line needs them, such as a fee, a percentage, a tax class, a geo zone or a minimum. For the geo zone check, use the stock query against `zone_to_geo_zone`, as in shipping.md.

## Using something up: `confirm()` and `unconfirm()`

- **`confirm(array $order_info, array $order_total)`** runs for each saved line of the extension when the order first moves into a processing or complete status. That is where to record a use or debit a balance. Return a status ID to divert the order when the line can't be honoured; the stock coupon returns `config_fraud_status_id` once its uses run out. Otherwise return nothing.
- **`unconfirm(int $order_id)`** runs when the order leaves those statuses, such as a cancellation or a refund. It undoes what `confirm()` wrote.
- **What `confirm()` needs comes from the order, never the session.** A gateway's callback runs in another session. The stock coupon and voucher read their code back from the line's title, between parentheses. Data that won't fit there goes in the extension's own table keyed by `order_id`, written by events on `catalog/model/checkout/order/addOrder/after` and `editOrder/after`. `editOrder()` rewrites the lines when an admin edits the order.

## An input on the cart page

The coupon, voucher, reward and shipping-estimate boxes are total extensions' catalog controllers.

- **The cart page loads every file in `catalog/controller/extension/total/`, installed or not, enabled or not**, and prints whatever `index()` returns. Journal prints them behind its Cart Panels option. So `index()` checks `total_{name}_status` first and returns `''` before touching anything else, above all a table an uninstalled extension doesn't have.
- **The input posts to the controller's own action**, which validates the value and keeps it in the session; `getTotal()` reads it from there. The stock coupon is the pattern: `index()` renders the box, and `coupon()` checks the code and sets `session.coupon`.
