# Authority, limits and constraint algebra

## Two kinds of thing, two rules for "absent"
- **Authority** is what a grant lets its holder reach: paths, hosts, commands, credentials, flows.
  **Absent means nothing.** A grant with no hosts has no network.
- **Limits** narrow authority from outside: guardrails, the project ceiling, budgets and time windows.
  **Absent means no additional limit.** A guardrail that says nothing about hosts leaves hosts alone.

The effective authority of a grant is the grant's own authority, intersected with every limit **that
names that dimension**. A limit never widens anything, and a missing limit never removes anything.

## The constraint types
| Type | Holds | Subset (`a ⊆ b`) | Intersection (`a ∩ b`) |
| --- | --- | --- | --- |
| `paths` | read and write sets of canonical paths; **every write path is an `AgentWritablePath`** | every path in `a` lies at or below some path in `b`, per set | for each pair, the deeper path if one contains the other, else nothing; then drop paths covered by others |
| `hosts` | canonical hosts (below) | every host in `a` is matched by some entry of `b` | entries of each side matched by the other; for two wildcards, the more specific if one's suffix contains the other's, else nothing |
| `commands` | absolute canonical executable paths; none may lie inside a writable path of the same grant | set inclusion | set intersection |
| `credentials` | credential names | set inclusion | set intersection |
| `budget` | one `Money` ([money.md](money.md)) | same currency and `a.max ≤ b.max` | same currency: the smaller; different currencies: **empty** |
| `flows` | source → destination pairs | every flow in `a` is covered by some flow in `b` | **pairwise**: for each `f ∈ a`, `g ∈ b` whose sources overlap and destinations overlap, the flow (source ∩, destination ∩); path sides by containment, host sides by the host rule, other sources by equality |
| `window` | `notBefore` (inclusive) and/or `notAfter` (exclusive) | `a` lies inside `b` | latest start, earliest end; empty when start ≥ end |

## Canonical forms
- **Paths** (`CanonicalPath`): absolute, with no `.` or `..` segments, and real (a project's folder is resolved
  when it is registered). Containment is by path segment, never by string prefix (`/a/bc` is not inside `/a/b`).
- **Hosts**: lowercase; internationalised names in IDNA A-label (punycode) form; no trailing dot; an
  optional port (`:443`), where an entry without a port means port 443 only. **IP literals are refused.** `*.example.com` matches any depth of subdomain (`a.b.example.com`) but never `example.com`.

## Rules
1. **Attenuation never trims silently.** A request is a subset of its grantor's effective authority or it
   is refused with `denied.outside_authority` listing the excess.
2. **Composition is intersection**, applied per dimension, only with limits that name the dimension.
3. **Empty means nothing.** An empty list grants nothing in that dimension (an empty network allowlist is refused
   as input: write no network instead); an intersection that comes out empty denies that dimension. If the task
   needs it, the award is refused.
4. **`network: open`** exists only on the root grant, which only you can approve.

## Test requirements
For every type: subset is reflexive and transitive; intersection is commutative, associative and
idempotent; `a ∩ b ⊆ a` and `a ∩ b ⊆ b`; nothing appears in an intersection that neither side allowed;
an absent limit is the identity for composition. Property-tested with fast-check; mutation-tested.
