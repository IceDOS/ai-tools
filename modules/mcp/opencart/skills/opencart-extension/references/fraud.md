# Fraud extensions

Read with extension.md; everything there applies here too.

A fraud extension decides, at the moment an order would become real, whether it goes to a review status instead. Core already holds back the stock, the coupon and the voucher for an order in that status, and the admin already has the controls to release it. The extension supplies the decision; it adds no hold flag, queue or approval page.

## The contract

**`check(array $order_info)`** in the catalog model `extension/fraud/{name}`. Return the `order_status_id` to divert the order to, or nothing to let it through.

Core calls it from `addOrderHistory()` for every enabled fraud extension, but only when all of these hold:

- the new status is one of the store's processing or complete statuses (*Settings → Option → Checkout*)
- the customer is not marked **Safe** on their account
- the history is added without **Override**, the checkbox on the admin order page's history form

As long as the review status is not itself a processing or complete status, a diverted order is not a processing order, so core skips everything that comes with one:

- the stock subtraction
- the coupon, voucher and reward redemption
- the affiliate commission

The confirmation email still goes out, and it names the status the payment asked for, not the review status: core's `mail/order` event runs before `addOrderHistory()`, so before the check. The admin releases the order by adding a processing status with Override ticked; that run skips the fraud check and does all of the above.

- **When several fraud extensions are enabled, the last one to return a status wins.** All of them run.
- **The customer's Safe flag is the allowlist.** Don't build another one.
- **`$order_info` is `getOrder()`'s row.** It holds `ip`, `forwarded_ip`, `user_agent`, `email`, `telephone`, both addresses, `total` and `customer_id`: check those before querying anything else.

## Settings

| Key | Meaning |
|---|---|
| `fraud_{name}_status` | core runs `check()` only when set |
| `fraud_{name}_order_status_id` | the status a suspicious order is moved to |

The store creates the review status itself, under *Localisation → Order Statuses*; the extension never installs one. Stock `ip` reads `fraud_ip_order_status_id`. The store-wide `config_fraud_status_id` belongs to the coupon and voucher totals, not to fraud extensions.

## An outside scoring service

- **Call it inside `check()`** with a short timeout.
- **A failed call lets the order through and logs the failure.** A service outage must never stop every sale.
- **Keep the score and the reason** in the extension's own table keyed by `order_id`, because the admin needs to see why an order was held.

## The tab on the admin order page

`sale/order/info` gives every enabled fraud extension a tab. The tab's content comes from the **admin** route `extension/fraud/{name}/order`, and its title is the extension's `heading_title`. An empty string means no tab. The rules for that `order()` method are the payment tab's, in [payment.md](payment.md):

- guard on installed, not on permission
- namespace the language
- the template is a fragment
