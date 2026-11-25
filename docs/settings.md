# Settings

Settings is the read-only shared resource for user and project configuration.
It owns the caller-supplied project and user coordinates, their precedence,
failure isolation, provenance, and observation. It owns no product namespace,
entry name, record grammar, default, or admission policy.

## Scope and observation

Settings owns loading as well as the immutable value it returns. The caller
supplies an already resolved project directory coordinate and, when needed, a
user-home coordinate. The project coordinate is explicit cwd, not an invocation
to resolve a World. Omitting it selects no project scope: loading neither uses
the ambient working directory as a substitute nor searches ancestors. When the
project management directory and user configuration directory resolve to the
same canonical coordinate, Settings
reads that file once as user scope and reports project scope as absent. This is
an equal-coordinate rule, not a home-directory exception. An omitted project
coordinate means there is no project scope, rather than permission to guess one.

Each scope is independently observed as available, absent, or unavailable.
Missing configuration is ordinary absence; a read, decoding, or outer-resource
failure remains scoped failure with bounded diagnostic evidence. One scope's
failure never makes an unrelated scope or namespace look empty. A namespace
refers to an already reported scope failure without repeating its cause;
a malformed namespace retains its own local cause.

Settings exposes resolved views of the namespaces observed in its loaded scopes,
as well as lookup of an individual named namespace. These remain opaque product
material and use the same resolution and failure rules. A malformed
namespace affects that namespace when it is selected, not unrelated namespaces.
An unavailable higher scope cannot silently fall through to a lower candidate:
the caller must see that the potential shadowing authority could not be read.

## Shadowing and product custody

When both scopes supply the same named entry, the project entry shadows the
whole user entry. Settings never deep-merges record fragments or fabricates
per-field provenance. A resolved value retains whether it came from project or
user scope and reveals when it shadowed a lower candidate. Namespace and entry identities remain exact,
including opaque names that coincide with ordinary object properties. Empty
namespaces and empty, false, or null values remain observed content rather than
absence.

The consuming product owns its entry names, internal grammar, defaults,
validation, and the moment at which an invalid selected value is refused.
Unknown namespaces and unselected entries remain opaque to Settings so one
product cannot prevent another product or a future version from reading its
own material. Settings never imports Contract, Git, Akuma, or provider
vocabulary to validate it.

Settings observations, including nested values and diagnostic evidence, are immutable input to a consumer's own decision. A
consumer may freeze the resolved value it used for a durable decision, but
later edits do not rewrite that decision. Settings itself has no write command,
no mutation API, no secrets-redaction fiction for the local trusted-user
boundary, and no execution role.

A consumer captures one loaded Settings value and reads a namespace only when
the operation that needs it runs. Reading no namespace validates none: an
unselected or malformed namespace stays invisible until its own consumer selects
it, and one consumer's scoped failure never contaminates unrelated construction,
reads, or verbs. The consumer owns the failure it surfaces; Settings owns only
the resource and scope observation, whose native error remains the cause.

## Presentation and boundary

The CLI may present scope availability, selected entries, source, and shadowing
as a read-only diagnostic. That presentation neither validates opaque records
nor becomes a configuration editor. Product-specific errors identify the
consumer that selected the material; Settings errors identify only resource or
scope observation. Literal file layout and configuration shapes belong to the
resource implementation and leaf help, not Settings law.
