# Development history · 迭代记录

## 1.1.0 — build 5 (2026-12-31)

- Fix accidental destination navigation from the mouse click that can follow a completed flow-board drag. The pending inbox stays selected; a deliberate fresh click remains available for viewing a destination.
- Keep the pending drawer open when the final pending item is assigned. The lower console shows the correct remaining items or an empty state.
- Add an isolated Electron UI regression using synthetic files for consecutive routes, post-drop compatibility click, explicit navigation, one-click archive, and empty pending drawer.
- 保持待分配视图，修复拖放后误切换去向及最后一项分配后待分配抽屉被关闭的问题；现有归档安全与公开版独立数据目录不变。

## 1.1.0 — public build 4 (restored source update)

This is an audited public adaptation of the locally installed 1.1.0 build 4, not a recreation of missing Git commits. Public storage, bundle identifiers, generic defaults, and manual archiving are unchanged.

| Verified local snapshot | Changes / evidence |
| --- | --- |
| 2026-12-26, 1.0.0 build 1 | Source handoff and packaged rollback identify the original Studio layout. |
| 2026-12-26, 1.1.0 builds 2–3 | Recoverable packaged rollback builds; their main JavaScript source matches. Iterative menu-bar, recognition and window work occurred during these builds. Exact per-build source history was not retained. |
| 2026-12-26, 1.1.0 build 4 | Asynchronous directory and syllabus enumeration, staged local inventory, bounded recognition workers, cloud metadata checks, updated assignment and stale-identity guards, and native window/tray refinements. |
| 2026-12-31 | New orange layered funnel artwork: editable SVG and multi-resolution macOS ICNS. |

Public changes in this update:
- Staged inventory and asynchronous recognition keep local entries interactive while a watched root is slow or pending permission; invalidate stale results.
- Add Office owner-file protection, cloud placeholder checks, and assignment rollback/version checks.
- Updated window, drag/drop, and inbox rendering; retain the existing public icon asset licences.
- Update package/build version metadata to 1.1.0 (build 4), and install original orange funnel artwork.
- Preserve empty course/topic defaults, isolated public data directories, and opt-in automatic archiving.

No backup user data, receipts, cached documents, model weights, personal settings, or binaries from historic app bundles are included.

### 本次公开版更新

本次同步经过核验的本机 1.1.0 build 4 源码和橙色图标。保留公开版独立数据目录、通用分类规则及默认关闭自动归档的约束。build 1、2、3 由本地安装回退包证实，仅写入可核验的迭代记录，不补造 Git 历史。

This timeline uses source snapshot dates and regression tests. Dates indicate when relevant files were last edited in the source collection. They do not establish release dates. The source checkout had no commits to import.

| Snapshot | Design decisions and evidence |
| --- | --- |
| 2026-11-11 | Separate settings, events and state. Keep an invalid configuration intact so recovery cannot silently discard user changes. [Storage](engine/storage) |
| 2026-12-02–03 | Move document extraction into a separate process, add native text handling and support an optional local embedding model. [Extraction](engine/text.js) · [Native implementation](native/filefilter-core/src) |
| 2026-12-07 | Separate suggestions from archive operations. Use move plans and receipts to handle name collisions and undo. [Archive](engine/archive.js) · [Tests](tests/safety.test.js) |
| 2026-12-15 | Refine the routing board, destination picker and retry behavior for cloud placeholders. [Board](renderer/flow.js) · [Retry policy](engine/cloud-retry.js) |
| 2026-12-19 | Prepare a clean public tree with isolated support storage, generic rules, manual archiving and synthetic test fixtures. [Defaults](engine/default-config.json) · [Public tests](tests/public.test.js) |

## 版本脉络

开发重点从配置与记录分离，逐步转向本地识别、批量归档、可撤回操作以及云端文件的拖动稳定性。公开版单独建立数据目录，移除了个人规则和旧素材。上表按源文件修改时间和测试整理，未补造历史提交或版本号。
