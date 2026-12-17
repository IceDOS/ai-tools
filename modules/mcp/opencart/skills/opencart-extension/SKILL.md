---
name: opencart
description: "How to build on OpenCart 3 and write its extensions. For a store, with or without the Journal 3 theme: where a change belongs (settings, Journal options and modules, an existing extension, events, an OCMOD in system/*.ocmod.xml, a house extension or library, house CSS/JS), kept small and upgrade-safe, without touching OpenCart's or Journal's own files. For extension code of any type (module, payment, shipping, feed, total, dashboard) and a store's other own code (its storefront routes, models, language files, libraries): structure, controllers, models, language files, Twig views, install/uninstall, events, database, settings pages, ocmod XML and code style. Use this whenever the user wants to add, change, fix, review or restyle anything in an OpenCart or Journal store or in an OpenCart extension (a feature, a checkout or admin tweak, a text, a page's look, \"edit this controller/template\", \"patch core\", \"override the Journal template\"), or asks how something should be built on OpenCart, even if they never say OCMOD or extension."
---

# Building on OpenCart

These stores run OpenCart 3.0.x with Journal 3 in DDEV. Read the project's own notes first (CLAUDE.md, AGENTS.md,
docs/), and take versions from the code rather than from memory: `VERSION` in `index.php`, `JOURNAL3_VERSION` in
`system/library/journal3/build.php`, `php_version` in `.ddev/config.yaml`. Notes can be older than the code.

In an extension's own repository rather than a store, the guide is [references/extension.md](references/extension.md).

## The rule: OpenCart's and Journal's files stay as shipped

An upgrade replaces vendor files. Every edit inside one has to be found, understood and re-applied by hand, and until
then the store silently loses it. HomePraktika carried 67 edited core files through its 3.0.3.2 → 3.0.5.1 upgrade and
needed a toolkit of diff checks to bring them across. Otticacenter's Journal update replaced 122 files at once; its
hooks outside Journal carried over, with a few OCMOD searches adjusted afterwards. An edited vendor file also hides:
whoever reads it assumes it is stock.

**Vendor files**, which are not edited:
- **OpenCart**: every file of the stock release, under `admin/`, `catalog/` and `system/`. That includes the stock
  `en-gb` language files, the default theme's templates and the bundled extensions (`extension/payment/cod.php`…).
  To check one: `git cat-file -e vendor/opencart:<path>` where the repository keeps a stock branch (HomePraktika
  does). Otherwise compare with the release (`github.com/opencart/opencart`, tag of the store's version, `upload/`).
- **Journal**: its folders (`system/library/journal3/`, `catalog/controller/journal3/`, `catalog/model/journal3/`,
  `catalog/view/theme/journal3/`, `admin/controller/journal3/`, `admin/model/journal3/`,
  `admin/view/template/journal3/`, `admin/view/javascript/journal3/`), except files the store
  added there (HomePraktika lists them in `tests/upgrade/journal_house_files.txt`).

**Everything else may be edited**: the store's own code (house extensions, `system/library/<house>/`,
`catalog/controller/<store>/`, `system/*.ocmod.xml`, `tools/`), language packs OpenCart doesn't ship (`el-gr`), and
third-party extensions. Two cautions: a reusable house extension is changed in its own repository and copied in, and
a third-party extension whose vendor still ships updates is better hooked from outside
([extensions.md](references/extensions.md)).

## Where a change belongs

Take the first rung that does the whole job. Each one further down costs more to keep alive.

1. **Configuration.** An OpenCart setting, a layout or module position, an installed extension's settings, a Journal
   option. Many requests are a setting nobody found. Look at what is installed before building anything: Extensions ›
   Extensions, `oc_extension`, `admin/controller/extension/`, the names of `system/*.ocmod.xml`. These stores carry
   dozens of modules, and one may already do it.
2. **Journal's page builder.** Content and placement are Journal modules in layouts; house markup goes in through
   Journal's dynamic content, a route rendered inside a module ([journal.md](references/journal.md)). Look is
   Journal options and styles first, house CSS only for what they can't express.
3. **An event.** Add data to a view, change its HTML, react to a model call, add an admin menu entry: no file is
   rewritten, and it switches off with its extension ([extensions.md](references/extensions.md)).
4. **An OCMOD** in `system/<name>.ocmod.xml`, when the change must land inside a method or a template where no event
   reaches. Fixes to OpenCart's or Journal's own behaviour go in the store's `system/tweaks.ocmod.xml`, one commented
   operation each ([ocmod.md](references/ocmod.md)).
5. **A house extension** when the feature has settings, admin pages, tables, a storefront route, a feed or a
   checkout method. Its hooks are events and, where needed, its own OCMOD ([extensions.md](references/extensions.md),
   then [extension.md](references/extension.md) for its files).
6. **House JS** for storefront behaviour the server doesn't need to enforce. Prices, stock, validation and permissions
   are decided server-side, never only in the browser.

EnterMoto's spec puts the hooks in this order of preference: Journal dynamic content, events, JavaScript, OCMOD.

## Keep it small

- Solve the request with the least new machinery. One mechanism per change; combine an event, an OCMOD and JS only
  when each does a part the others can't.
- Reuse what is there: OpenCart's layouts, modules, custom fields, options, Language Editor and events; Journal's
  modules and styles; the project's house libraries (the CLAUDE.md of a store lists them). Don't port a pattern from
  a third-party module into house code just because it is nearby.
- No settings, abstractions or "future" hooks nobody asked for. A store's code is read by the next person fixing a
  checkout at night.
- A feature's every hook (event handler, OCMOD insertion, JS) checks the feature's status setting, so switching it off
  in admin really turns it off.

## House code is written like an extension

The code style in [references/extension.md](references/extension.md) is the house style for every file a store writes
itself, whether or not it is an extension: a storefront route in `catalog/controller/<store>/`, its model, its Twig
view and its language file, a house library. Read it before writing any of them. Its language files above all
(section 8): one `$_ = [...]` array, grouped by prefix with section markers and its pairs aligned, never one
`$_['key'] = ...;` line per string; no language key copied into `$data`; and a namespaced load for code that runs
inside another page, which a Journal dynamic-content route always does, so its keys can't overwrite the host page's.
Its loader calls (section 11): `load->language()`, `load->library()` and `load->model()` only stack with their own
kind, and a blank line ends each block, so a library or language load never sits on the line after a model load.
This is for the store's own files only: OpenCart's and Journal's keep the style they ship with and are never
restyled.

## Before you change a file

- **Find what runs.** When any OCMOD touches a PHP or Twig file, OpenCart executes the compiled copy under
  `system/storage/modification/`. Read that copy; never edit it (the next refresh rebuilds it).
- **Find who depends on it.** Grep `system/*.ocmod.xml` (and `oc_modification`) for the file's path, and `oc_event`
  for its route. A line you reword in a house file can make another modification's search miss.
- **Find who renders it.** Journal replaces many of OpenCart's pages with its own controllers and templates
  (`catalog/controller/journal3/`, `catalog/view/theme/journal3/template/`); a template change for those goes there.

## After a change

- OCMOD: refresh, read `system/storage/logs/ocmod.log` for `NOT FOUND`, read the compiled file
  ([ocmod.md](references/ocmod.md)).
- Clear what caches it: the theme (Twig) cache and SASS from the admin dashboard, Journal's cache after a Journal data
  change ([journal.md](references/journal.md)), the asset's version query for CSS or JS.
- Exercise it: load the page or route, in admin too when it has an admin side, and run the project's tests.
- Report plainly what changed and where. If anything touched a vendor file, say so, and why.

## When a vendor file edit seems unavoidable

Almost any PHP or Twig edit can be an OCMOD: put it in `system/tweaks.ocmod.xml` with a comment saying why. What OCMOD
can't reach is a vendor JS or CSS file. Override that from a house file loaded after it (a wrapped function, a later
rule, a listener) before considering an edit. If an edit still has to be made:

- Keep it minimal, and mark it in the code with the store's name and the reason.
- Record it where the project keeps its inventory, so the next upgrade re-applies it: HomePraktika's
  `tests/upgrade/core_modified.txt` (OpenCart) and `tests/upgrade/journal_house_edits.tsv` (Journal); elsewhere, a
  note in `docs/` and the commit message.
- Tell the user it is a vendor edit and what was tried first.

## References

| File | Read it when |
|---|---|
| [references/ocmod.md](references/ocmod.md) | writing or debugging an OCMOD, or anything touched by one |
| [references/extensions.md](references/extensions.md) | building a feature as an extension, using events, hooking into another extension, installing, CLI, tests |
| [references/journal.md](references/journal.md) | anything Journal: its options, modules, styles, build scripts, house CSS/JS, texts, known traps |
| [references/extension.md](references/extension.md) | writing or reviewing an extension's own files or any other house code (a storefront route, its model, view and language file, a library), in a store or in the extension's own repository: structure, install, events, DB, language, settings page, ocmod XML, code style |
| references/[payment.md](references/payment.md), [shipping.md](references/shipping.md), [fraud.md](references/fraud.md), [feed.md](references/feed.md), [analytics.md](references/analytics.md), [total.md](references/total.md) | an extension of that type: the contract core calls it through, the stock settings, and what core already does for it |
