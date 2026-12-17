# House extensions, events and store code

Read with SKILL.md. This file is about where a store's own code goes and how it hooks in. How to write the extension's
files (structure, constants, install/uninstall, DB, language, settings page, code style) is
[extension.md](extension.md): read it before writing any of them.

## When a feature is an extension

Build one when the feature has any of: settings staff change, an admin page or tool, its own tables, a storefront
route, a feed, a payment, shipping or order total method, or hooks that must switch off together. An extension gives
all of that one switch, one install that creates it and one uninstall that removes it, and the store's admin already
knows how to show it. A two-line behaviour change with no settings is an OCMOD in `tweaks.ocmod.xml`, not an extension.

Use the stock types (`module`, `total`, `feed`, `payment`, `shipping`, `fraud`, `dashboard`, `report`) and the stock
folders (`admin|catalog/controller/extension/<type>/<name>.php` and friends). Shared logic goes in
`system/library/<name>/`, extension config in `system/config/<name>/`. Templates go under
`catalog/view/theme/default/template/extension/…`: Journal falls back to the default theme for templates it doesn't
have. Strings ship in every language the store runs (here `en-gb` and `el-gr`).

## Where the code comes from

- **The store's own extensions** (named for the store or the feature: `ottica_*`, `gift_wrap`) live only in the
  store's repository. Edit them there.
- **Reusable house extensions** are developed in their own repositories (`~/Projects/Extensions/opencart-<name>`, an
  `upload/` folder and `install.xml`) and copied into each store, committed as
  `chore: update <Name> (opencart-<name> <sha>)`. Change them in their repository and copy them in again; an edit
  made only in a store's copy is lost at the next update.
- **Third-party extensions** (bought or downloaded) are not OpenCart's or Journal's, so editing them is allowed. If
  the vendor still ships updates, prefer hooking in from outside (below) or record the edit, because an update
  overwrites it.
- **Extension points**: some extensions ship a file meant for the store to edit, e.g. Quick Edit's
  `system/config/quick_edit/entities_custom.php`. Use those instead of editing the extension.

## Events

OpenCart's event system calls an action before or after a controller, model, view or language load, with the call's
data by reference. Events change behaviour without rewriting any file, survive upgrades as long as the route exists,
and switch off with the extension. Reach for them before OCMOD.

- `catalog/view/<route>/before`: add or change template data (`$data['x'] = …`).
- `catalog/view/<route>/after`: change the rendered HTML: find a stable anchor with `strpos()` and splice with
  `substr_replace()`. When the anchor gets fragile, add the data in a `before` handler and print it with a one-line
  OCMOD in the template instead.
- `catalog/model/<route>/after`: react to something that happened (an order's history added, a product saved).
- `admin/view/common/column_left/before`: add the extension's menu entries.
- `catalog/controller/journal3/<route>/after`: Journal's controllers are routes like any other.

Register them from an `EVENTS` constant in the extension's `install()` (delete by code first, then add each), remove
them in `uninstall()`, and make every handler check the extension's status setting. Handlers return nothing: a
returned value replaces the output and stops the handlers after it. [extension.md](extension.md) (§4–5) has the
signatures and the install code.

To change a third-party or reusable extension's behaviour in one store, hook its routes with events from a house
extension rather than editing it (Otticacenter's gift wrap reaches Sales Desk entirely through events plus a two-line
OCMOD for its prints).

## Storefront pages and blocks

A house storefront route (`catalog/controller/<store>/<page>.php`, or an extension's catalog controller) renders
markup; a Journal module with dynamic content places it in a layout ([journal.md](journal.md)). No template of
OpenCart's or Journal's changes.

## Installing and data

- Install through Extensions › Extensions (or the project's scripted equivalent, e.g. EnterMoto's
  `.ddev/oc-extensions.json` run by `ddev oc-install`), so permissions, events, settings and tables are created by
  `install()`. Never copy `oc_event`, `oc_modification` or `oc_extension` rows between stores, and never create an
  extension's tables or events by hand.
- Schema changes ride the extension's `install()`: `CREATE TABLE IF NOT EXISTS` plus a migrate step that checks a
  column before altering, so reinstalling upgrades the table.
- Data that has to reach production (settings, Journal modules) goes in something re-runnable: the theme build, or an
  idempotent SQL patch. The stores' `migrate.php` copies data from an old store and never touches events or
  modifications.

## Command line

EnterMoto and Otticacenter have a house `cli.php`: `php cli.php <route> --key=value` boots the catalog without a
session and runs the route (feeds, sitemaps, cron jobs). A controller can tell with `$this->registry->has('cli')`.
Prefer it over a public URL with a secret token for scheduled jobs, where the project has it.

## Tests

Use what the project has: Otticacenter runs PHPUnit against the DDEV store (`ddev phpunit`), with every change reverted
in `tearDown`, and Playwright (`ddev playwright test`) for flows; HomePraktika has smoke and upgrade checks in
`tests/upgrade/`. Never let a test send a real voucher, payment or order to an outside service.
