# Feed extensions

Read with extension.md; everything there applies here too.

A feed is a URL that some other system fetches, such as a marketplace, a price comparison site or a search engine. It is one catalog controller writing one document. Core only lists it under *Extensions → Feeds* and keeps its settings; there is no other contract.

## The contract

**`index(): void`** in the catalog controller `extension/feed/{name}`, reached at `index.php?route=extension/feed/{name}`. The admin page shows that address, built from `HTTP_CATALOG` or `HTTPS_CATALOG` so it is always the storefront's own.

```php
public function index(): void
{
    if (!$this->config->get('feed_example_status')) {
        http_response_code(404);

        return;
    }

    $this->response->addHeader('Content-Type: application/xml; charset=utf-8');
    $this->response->setOutput($output);
}
```

- **Check `feed_{name}_status` first**, and answer 404 when the feed is off. The stock feeds answer an empty 200 instead, which the fetching side reads as "no products".
- **Send a built document through `$this->response`**, never `echo` and `exit`, so the store's compression and output events still apply. A streamed file (below) is the one exception.
- **A private feed takes a token.** If it shows what the storefront doesn't, such as cost prices, exact stock or disabled products, add a `feed_{name}_token` setting and compare it with `hash_equals()`.
- **A friendly address** like `/skroutz.xml` is one rewrite line in the store's `.htaccess`, not code in the extension.

## Pin the context

A crawler has no session. The request runs in the store's default currency, and in whatever language its `Accept-Language` header picks among the store's languages. Every value that changes the content must therefore come from the feed's settings, or from a query parameter checked against the store's own list:

- the language
- the currency
- the customer group whose prices and specials apply
- the store

Never let it come from the request's defaults.

## The data

- **Small catalogues reuse `catalog/product`.** `getProducts()` already applies the storefront's rules: enabled, `date_available` passed, in this store, and the special and discount for the customer group. The stock feeds use it. It runs one query per product.
- **Large catalogues write one query in the feed's own model**, read in batches, with the same filters: `status = 1`, `date_available <= NOW()`, `product_to_store`, and the customer group's special and discount. Build only when `getProducts()` is measured too slow.
- **Large output is streamed.** Use `XMLWriter` into a temporary file under `DIR_DOWNLOAD`, never one huge string. Then clear the output buffers, send the headers, `readfile()` it and `exit`, deleting the file from a shutdown function so a dropped download still cleans up. The house example is `~/Projects/Extensions/opencart-google-merchant-feed`, which also offers zip and gzip.
- **Prices:**
  - `$this->tax->calculate($price, $tax_class_id, true)` gives the gross price that consumer marketplaces expect.
  - `$this->currency->format($value, $code, $currency_value, false)` gives a bare number in the pinned currency.
- **Links:** `url->link()` returns `&amp;` (extension.md §9). Decode it before handing it to `XMLWriter`, which escapes again.
- **Images:** use `model_tool_image->resize()` at the size the target asks for.

## Settings

`feed_{name}_status` is the only one core reads. Add only what the target needs, such as the pinned context above, a token, or a category mapping.
