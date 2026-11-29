# Public documentation (draft, private)

**Not public yet.** These pages are drafted in the private repository (decision log §68, ruling 4) and become public
at launch (§71: these pages and the technical specifications, each checked first for anything private). No patent is
filed (§71), and the licence is Apache-2.0, held by Notoris Technologies Limited.

They are written for someone installing and using AAS, from what AAS does today. They contain no concept-document
material beyond what a user needs, no internal plans, and no private fixtures.

| Page | For |
| --- | --- |
| [overview.md](overview.md) | What AAS is, what it is for, and how it works, in plain terms |
| [components.md](components.md) | Every part of AAS named and explained, from the Sentinel to the audit log |
| [getting-started.md](getting-started.md) | Installing a release, starting a project, and the first approval |
| [security.md](security.md) | What AAS protects, against whom, how, and what it does not do; how to report a problem |
| [specs/](specs/) | The technical specifications: canonical JSON, signatures, the audit log, errors, logging, constraints, money and migrations. Copies of `docs/specs` without internal references, checked against what the code does (Phase 11) |

The command reference is `aas help`; it is not repeated here.
