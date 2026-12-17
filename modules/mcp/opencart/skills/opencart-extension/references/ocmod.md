# House OCMOD

Read with SKILL.md. OCMOD rewrites a PHP or Twig file of OpenCart, Journal or another extension into a compiled copy,
leaving the original on disk as shipped. It is the tool for a change that has to land inside a method or a template,
where no event reaches. The syntax table (attributes, positions, `index`, `regex`, `ignoreif`) is in the
[extension.md](extension.md), §10; this file is about using OCMOD in a store.

## Where house OCMODs live

`system/<name>.ocmod.xml`, in the store's repository. OpenCart's refresh reads every `system/*.ocmod.xml` straight
from disk, so there is nothing to upload: edit the file, refresh, done. (Uploading through the Extension Installer,
which stores the XML in `oc_modification`, is for distributable extensions with an `install.xml`.)

- **One file per concern**, named after what it does (`gift_wrap.ocmod.xml`, `prescription.ocmod.xml`), with a
  unique `<code>`. A feature's OCMOD sits beside the extension it belongs to in spirit, so it can be found and removed
  with it.
- **Fixes to OpenCart's or Journal's own behaviour** that belong to no feature go in one `system/tweaks.ocmod.xml`
  (EnterMoto and Otticacenter each keep one with a few hundred operations). Every operation gets a one-line comment
  above it saying why. That file is the store's inventory of how it differs from stock.
- **Edits carried over from a vendor file** (an old in-place edit converted to OCMOD) can be gathered per vendor, e.g.
  `journal3_<store>.ocmod.xml`, whose header comment points at the inventory and the check that guards it.
- A `system/*.ocmod.xml` file has no enable switch in admin: it applies while it exists. To switch one off, rename it
  so it no longer ends in `.ocmod.xml`, then refresh. Better still, make the inserted code itself check the feature's
  status setting, so turning the extension off in admin turns its OCMOD off too.

## Order

Refresh applies `system/modification.xml`, then the `system/*.ocmod.xml` files in alphabetical order, then the enabled
modifications in `oc_modification`. Each one searches the result of those before it. When two modifications touch the
same file, a search must match the text as the earlier ones left it; prefer anchors that nobody else changes, and
keep related operations on one file together in one modification.

## Writing a search that survives

- **One line, unique, stable.** OCMOD matches line by line, so a search spanning lines never matches. Pick a line an
  upgrade is unlikely to reword: a method signature, a `$data['x'] = …` assignment, a distinctive Twig tag. Check the
  line is unique in the file, or set `index`.
- **Add, don't replace.** `position="before"` or `"after"` leaves the stock line in place, composes with other
  modifications and keeps working when upstream changes code around it. Replace only what must disappear.
- **Prefer data over markup.** To change what a page shows, add a variable in the controller (`$data['x'] = …`)
  and print it in the template with a small Twig insertion, rather than rewriting a block of markup.
- **Choose the failure mode on purpose.** When a search finds nothing:
  - `error="skip"` skips that operation and goes on: for operations that stand alone.
  - `error="abort"` drops the whole modification: when a half-applied set would break the file (one operation
    defines a function another calls).
  - anything else, `error="log"` and the default included, logs it and stops the remaining operations of that
    `<file>` block.
- `path` takes globs with braces and `|`-separated lists:
  `catalog/controller/product/{category,search,manufacturer}.php`.
- OCMOD reaches PHP and Twig only. JavaScript and CSS are served from disk past the modification cache: change them
  with a house file loaded beside them.
- Language strings for a core page can be added by an OCMOD on the core language file (`position="before"` an
  existing `$_['…']` line); a house extension's own strings stay in its own language files.

## After every change

1. Refresh: Admin › Extensions › Modifications › Refresh (route `marketplace/modification/refresh`), or the
   project's command-line tool if it has one (EnterMoto: `ddev exec php tools/refresh-modifications.php`).
2. Read `system/storage/logs/ocmod.log` for your `MOD:` block. Every `NOT FOUND` is an operation that did not apply.
3. Read the compiled file under `system/storage/modification/` (the path mirrors the source: `catalog/…`, `admin/…`,
   `system/…`) and confirm the insertion sits where you meant.
4. Clear the theme cache (Twig) when a template changed, and load the page.

## What actually runs

Once any modification touches a file, OpenCart runs the compiled copy in `system/storage/modification/`, not the
file you see in `catalog/` or `admin/`. So:

- To know what a page really executes, read the compiled copy.
- Never edit the compiled copy: the next refresh rebuilds it from the sources.
- An edit to a source file takes effect only after a refresh, and it can break someone else's search. Before changing
  any PHP or Twig file, grep `system/*.ocmod.xml` (and `oc_modification`, for uploaded ones) for its path, and after
  the change refresh and read the log.
- After an OpenCart, Journal or extension upgrade, refresh and read the log: `NOT FOUND` lines are the searches the
  upgrade broke. Fix the search in the OCMOD, never by re-editing the vendor file.

## Skeleton

A value added in the controller, printed by a small insertion in Journal's template (anchors from OpenCart 3.0.5.1 and
Journal 3.2.14):

```xml
<?xml version="1.0" encoding="utf-8"?>
<modification>
    <name>Delivery note on the product page</name>
    <code>delivery_note</code>
    <version>1.0</version>
    <author>…</author>
    <link>…</link>

    <!-- The note, only while the module is on. -->
    <file path="catalog/controller/product/product.php">
        <operation error="skip">
            <search><![CDATA[$data['review_status'] = $this->config->get('config_review_status');]]></search>
            <add position="after"><![CDATA[
			$data['delivery_note'] = $this->config->get('module_delivery_note_status') ? (string)$this->config->get('module_delivery_note_text') : '';]]></add>
        </operation>
    </file>

    <!-- First line of the product's stats (the macro receives the page's data as `context`). -->
    <file path="catalog/view/theme/journal3/template/product/product.twig">
        <operation error="skip">
            <search><![CDATA[{% if context.journal3_product_stock %}]]></search>
            <add position="before"><![CDATA[      {% if context.delivery_note %}<li class="product-delivery-note">{{ context.delivery_note }}</li>{% endif %}]]></add>
        </operation>
    </file>
</modification>
```

Use the author and link the project's other house OCMODs use; ask when there are none.
