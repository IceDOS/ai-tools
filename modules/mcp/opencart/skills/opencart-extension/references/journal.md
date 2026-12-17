# Journal 3

Read with SKILL.md. Journal 3 (3.2.x on these stores) is a theme and a page builder. Its PHP, Twig, JS and CSS are
vendor files, like OpenCart's core; the store's own look and layout live in the database.

## Contents
- Where Journal keeps things
- The rule: change Journal through its options
- Scripted builds (tools/journal-theme)
- House output inside Journal pages
- House CSS and JS
- Behaviour Journal's options can't give
- Texts
- Traps

## Where Journal keeps things

| What | Where |
|---|---|
| Vendor code | `system/library/journal3/`, `catalog/controller/journal3/`, `catalog/model/journal3/`, `catalog/view/theme/journal3/` (templates, js, stylesheet, icons), `admin/controller/journal3/`, `admin/model/journal3/`, `admin/view/template/journal3/`, `admin/view/javascript/journal3/` |
| Skin options (global look: colours, product cards, page, header/footer choice) | `oc_journal3_skin_setting`, one row per option per skin |
| System settings (performance, custom code fields, store-wide behaviour) | `oc_journal3_setting`, grouped by `setting_group` |
| Modules: headers, footers, menus, sliders, banners, product lists, filters, blocks… | `oc_journal3_module` (`module_type`, `module_data` JSON) |
| Layouts: rows, columns and modules per OpenCart layout | `oc_journal3_layout` |
| Reusable named styles (button, form_input, accordion, pagination, title, …) | `oc_journal3_style`, referenced from options as `__VAR__NAME` |
| Variables: colours, fonts, breakpoints, gradients, shadows | `oc_journal3_variable` |
| Each option's schema: type, default, selector, the CSS it writes | `system/library/journal3/data/settings/<group>/<name>.json` |
| CSS generated from the options | `catalog/view/theme/journal3/assets/*-css.css`, rebuilt when its cache is cleared |

The option schemas are the manual. Before guessing at CSS, find the option: grep the JSON under `data/settings/` for
the selector you see in the browser (`.products-filter`, `ul.pagination`…). Each entry names the option, its type and
the CSS rule it writes, `!important` included. Journal fills every option a module, layout or skin leaves unset with its
schema default, so stored data only needs the options that differ.

## The rule: change Journal through its options

Store staff edit the theme in Journal's admin. A look built from Journal's options stays editable there, survives a
Journal upgrade and responds to Journal's breakpoints. A look written in CSS or in an overridden template does none of
that. So, in order:

1. **An option of the module, skin, page, layout or style.** Most visual requests are an option: colours, fonts,
   spacing, borders, radius, shadows, icons, visibility, alignment, items per row, responsive values per breakpoint.
2. **A style copied from one of Journal's** (`BRAND_PRIMARY`, `DEFAULT`…) and adjusted, then selected in the option
   that takes a style. This gives a named, reusable look ("Homepraktika Card Cart") instead of repeating values.
3. **A module Journal already has**, configured, instead of new markup: blocks, banners, product lists, links menus,
   the filter, the off-canvas cart.
4. **House CSS** only for layout options can't express (grid placements, moving elements, pseudo-element icons).
5. **House JS** only for behaviour.

Never override Journal's Twig templates (copying them into a theme of your own, or editing them in place): an
overridden template pins that Journal version, silently misses fixes, and breaks on the next upgrade. Journal's own
`stylesheet/custom.css` was evaluated and rejected: it is versioned by Journal's build number rather than its content
(browsers keep a stale copy for the store's one-year cache), and it loads before the CSS of the settings, so it loses
to them.

## Scripted builds (tools/journal-theme)

A redesign or anything repeated across stores goes in a build script rather than in admin clicks, so it can be
reviewed, rerun on a fresh database and ported. EnterMoto's `tools/journal-theme/` is the reference implementation;
HomePraktika copies it. The shape:

- `lib.php` – helpers that write Journal's tables: `module()`, `moduleMerge()`, `cloneModule()`, `layout()`,
  `routeLayout()`, `skin()`, `skinMerge()`, `setting()`, `variable()`, `style()`, `styleCopy()`, `styleMerge()`,
  `ocSetting()`, `ocTranslation()`, `clearJournalCache()`, and value builders `color()`, `background()`,
  `spacing()`, `border()`, `radius()`, `shadow()`, `font()`, `responsive()`.
- `parts/*.php` – one file per area (foundation, header, footer, home, category, product…), required in order by
  `build.php`.
- `dump.php` – prints what Journal has stored, to read an existing module or the demo's before changing it.
- Run inside the container: `ddev exec php tools/journal-theme/build.php`.

Rules that keep it safe to rerun:

- **Idempotent.** Modules are found by name (`"<Store> / Header"`), updated in place, and keep their id; styles are
  rebuilt from their source each run. Running the build twice changes nothing the second time.
- **Store only what you set.** Journal fills the rest from the schema, so a later Journal default change still
  reaches the store.
- **Responsive values** go in the option's `_multi` list keyed by a breakpoint variable
  (`responsive('valuePadding', spacing(...), [BREAKPOINT_PHONE => spacing(...)])`). Module margins, grid items and
  style values all accept it.
- **Clear Journal's cache** after writing: its cache files in `DIR_CACHE` (`journal3.*`) and the generated
  `assets/*-css.css`. Otherwise the storefront keeps the old look.
- **Journal's tables are utf8mb3.** JSON written there must keep characters beyond it (emoji) escaped.
- Module ids of Journal's bundled demo library are the same across stores on the same Journal version, so a template
  module from one store's build means the same module on another.

## House output inside Journal pages

Journal's text, blocks, product tabs, slider and gallery modules have a content type `dynamic`: Journal calls
`$this->load->controller(<route>)` and puts the output where the module sits. That is the way to put house markup
into a Journal page (a parts finder bar on the home page, a "fits these bikes" tab on the product page, a welcome
panel on the account page) without patching a template:

1. A controller renders the markup: an extension's (`extension/module/parts_finder/bar`) or a house storefront route
   (`catalog/controller/<store>/account.php`). Either is written in the house style of [extension.md](extension.md),
   its language file included; it runs inside the host page, so it loads that file namespaced (section 8).
2. A Journal module with `'contentType' => 'dynamic', 'dynamic' => '<route>'` is placed in the layout, by the build
   script, guarded by whether the extension is installed. On the product page under the cart buttons, that is a
   Product Blocks module with position `details` and `blockType` `grid` holding a Blocks module with the dynamic item:
   a Product Blocks module's own items (`blockType` `custom`) lack options Journal's blocks code reads (`gallery`,
   `type`), and 3.2.14 prints two PHP warnings on every product page.
3. The controller returns `''` when it has nothing to show, and Journal shows nothing.

## House CSS and JS

One stylesheet and one script per store (e.g. `catalog/view/javascript/<store>/<store>.css|.js`, outside Journal's
folders), linked from Journal's Custom Code settings with a version query that changes with the file's content:
EnterMoto `@import`s its CSS at the top of Custom CSS above a "write your changes below" note and adds its JS to the
header code with `defer`; HomePraktika links both from the header code. Either way the build replaces only its own
lines and leaves the rest of those fields to store staff. An extension's own CSS stays neutral and structural; the
store's look of it belongs in the house CSS.

- House CSS loads after Journal's CSS, so it wins only at equal or higher specificity. Journal's module rules are often
  `(0,4,0)` (`.main-products-style.product-grid .product-thumb …`); prefix your selectors to match rather than reaching
  for `!important`.
- An option that writes `!important` (form inputs, a filter button's padding) can't be overridden from CSS: set the
  option instead, with responsive values for phones.
- Comment why a rule exists ("Journal's option X can't do Y"), so the next person knows it isn't a shortcut.

## Behaviour Journal's options can't give

- **Journal's PHP** (`catalog/controller/journal3/*.php`, its models and library): change it with OCMOD
  ([ocmod.md](ocmod.md)), gathered in one `system/journal3_<store>.ocmod.xml` whose header names its inventory.
- **Journal's JS** can't be reached by OCMOD (the browser loads it from disk). Add behaviour from the house script:
  listen to the DOM, wrap a global function, or observe a container Journal re-renders. Journal's AJAX filter, for
  one, replaces `.main-products-wrapper` without firing an event: a `MutationObserver` on its parent is the hook.
- Edit a Journal file in place only when nothing above works, and record it (SKILL.md, "When a core edit is
  unavoidable").

## Texts

- Journal's own texts are options with a value per language (`lang_<language_id>`); unset languages fall back to the
  default language.
- OpenCart's interface strings come from the language files and can be overridden per route in the Language Editor
  (`oc_translation`). Journal 3.2.14 caches these overrides wrongly (filed under the first route of the request), so an
  override can silently not apply; HomePraktika fixes it in its `journal3_homepraktika.ocmod.xml`.
- These stores prefer a text where people will look for it: in the house JS or the build script when the house code
  draws it, in the language file of the house extension when that extension renders it, rather than in a database row
  nobody can grep.

## Traps

Options and data
- "Icon: none" writes `content: none !important` on the element's `::before`; draw a house icon on `::after` with
  `order: -1`.
- Footer rows and columns render no `customClass`, only modules do; find a row in CSS with `:has(.module-class)`.
- A footer column's `width` defaults to 100 and writes `min-width: 100%`; set it to `''` for a column laid out in CSS.
- The title style puts `margin-bottom: 1.25em !important` on every `.title`; set its `valueBottomSpacing` instead.
- An image module whose dimensions equal the file's size serves the same file as its 2x image, drawn at half width.
  Use `fillType` `fill` and set the width through `maxWidth`.
- A filter item's `hideInput` reads inverted: `'true'` shows the checkboxes.
- The page style's `SideColGlobalGridItemsContainerStyle` wraps every side-column module in a card.
- The filter module's `mobileButtonPadding` defaults to `1.2em 2.2em !important`. Icon codes differ per store's icon
  font: check `catalog/view/theme/journal3/icons/selection.json` before choosing one.

Markup and CSS
- A product card's `.wish-group` carries `transform: translate3d(0,0,0)`, which becomes the containing block of an
  absolutely placed heart.
- Moving the page `h1` out of `.page-title` drops Journal's title margin and keeps both of its dividers
  (`h1::after` and `span::after`) and a bottom border.
- Journal hides pagination arrows' links (`visibility: hidden`) and shows only their `::before`, so a ring or
  background on the link never paints.
- A banner link is `container-type: inline-size`, which blocks `grid-template-rows: subgrid`.
- With the off-canvas cart (`cartDropdown` false), `#cart` loses Bootstrap's `dropdown` class and its
  `position: relative`.

JS
- Journal's `cart.update(key, qty)` posts `key`/`quantity`, while OpenCart's `checkout/cart/edit` reads
  `quantity[key]`, so it silently does nothing; post `quantity[key]` yourself.
