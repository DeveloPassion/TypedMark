# TypedMark

TypedMark tooling for the open [TypedMark specification](https://github.com/DeveloPassion/TypedMarkSpecification).

The command `typedmark` reads, checks, and changes collections of the `0.1.x` to `0.5.x` lines. The JSON Schemas come
with it. `schemas/` is an exact copy of the ones in the specification, which stays the source of truth.

## Install

You need [Node](https://nodejs.org) 22 or newer for the command, and [Bun](https://bun.sh) to build it. The command is not on
npm yet, so build it from a clone:

```sh
git clone https://github.com/DeveloPassion/TypedMark.git
cd TypedMark
bun install --frozen-lockfile
npm install -g "$(bun run --silent package)"
```

`bun run package` makes `dist/typedmark-<version>.tgz` and prints its path. The last line also works in PowerShell. The command
then works in each folder, without the clone and without Bun, and `npm uninstall -g typedmark` removes it:

```sh
typedmark validate my-notes
typedmark --help
typedmark validate --help
```

Without an installation, `bun src/cli.ts` in the folder of the clone takes the same arguments as `typedmark`.

## Commands

```sh
# Advertise implemented contracts
typedmark capabilities

# Validate one collection
typedmark validate <collection-directory>

# Say what a collection holds: its types, views, and findings in numbers
typedmark describe <collection-directory>

# Read one note with its values, links in both directions, and findings
typedmark read <collection-directory> <note>

# Serve one collection to an AI assistant over MCP; add --write to allow writes
typedmark mcp <collection-directory>

# Execute a standalone portable query without altering collection declarations
typedmark query <collection-directory> --query <descriptor.json> --query-version 0.1.0

# Compare one checked-in conformance vector with its expected report
typedmark run-vector <vector-directory>

# Instantiate a system as a self-contained working collection
typedmark instantiate <system-directory> <target-directory> --name <collection-name>

# Plan making a folder of notes a collection, without a change of any note; add --write to apply
typedmark adopt <folder> --system <system-directory> --name <collection-name> --description <text>

# Combine several systems into one new collection; a later source wins
typedmark compose <target-directory> --name <collection-name> --description <text> --source <system-directory> --source <system-directory>

# Plan moving a collection to a newer release of its system; add --write to apply
typedmark update <collection-directory> --from <old-system-directory> --to <new-system-directory>

# Plan adding a system to a collection that exists; add --write to apply
typedmark add <collection-directory> --system <system-directory>

# Plan raising a collection or a system from an earlier line of the specification to 0.5; add --write to apply
typedmark upgrade <collection-or-system>

# Plan another status for a checklist item of a note; add --write to apply
typedmark set-item <collection-directory> <note-path> --line <line> --digest <digest> --checked true

# Plan the move of a row in a writable view: a card, a branch, a day, or a span; add --write to apply
typedmark move <collection-directory> <view-id> <note-path> --digest <digest> --column <value>

# Plan adding text at the end of a section of a note; add --write to apply
typedmark capture <collection-directory> <note-path> --text <text> --heading <heading>

# List the links that stop working without a note, and plan to delete it; add --accept <list> and --write to apply
typedmark delete <collection-directory> <note-path>

# Show what brings each outdated expansion up to date; add --write to apply
typedmark refresh <collection-directory>

# Plan another name for the metadata directory, such as a visible one; add --write to apply
typedmark rename-metadata <collection-directory> <new-name>

# List what a translation file of a language still needs
typedmark translations <collection> --language <tag>

# Refuse an automatic update when source history cannot classify it
typedmark migration-readiness <system-directory> --from <installed-version>
```

Each command uses the JSON Schemas that come with it. `--schemas <directory>` takes the ones of another folder, such as
`schema/json-schema` in a checkout of the specification. See the [decision about the installed command](docs/decisions/095-installed-command.md).

To work on the tool itself, keep a checkout of the specification, the example, and the marketplace beside this repository:

```sh
bun run test
bun run typecheck

# Run the golden vectors through the engine for a browser
bun run engine

# Install the package in an empty folder, and compare it with the source files
bun run package:check

# Copy the JSON Schemas again after a change of the specification; a test compares them
bun run schemas
```

Validation emits one portable report to standard output. A collection with an
unsupported required extension produces an incomplete report rather than a
successful Core-only result. Validation runs are read-only; the vector runner
also hashes every input file before and after evaluation.

Reports identify the implemented version used for evaluation: the declared one, the
highest implemented version of its line for a newer one, and `0.5.0` for an unsupported or
malformed one. A newer
compatible root remains best-effort/incomplete; an unsupported root prevents
child interpretation and querying even when its diagnostic is suppressed.
Declared artifact versions and source bytes are preserved.

Markdown byte and text inputs now consume exactly one leading BOM and retain any
second BOM as content. The specification fixture checker also recognizes CR-only
frontmatter and rejects malformed UTF-8 instead of replacing bytes. Its optional
frontmatter check rejects top-level tagged sets while retaining nested opaque
values. See the [input-boundary decision](docs/decisions/011-text-input-boundaries.md).

YAML version directives no longer switch TypedMark frontmatter away from Core
resolution. Boolean-like words, numeric forms, implicit merge-looking keys and
duplicate checks keep their YAML 1.2 meanings across validation and import.
Explicit known tags and aliases remain supported without rewriting source files;
see the [fixed-Core decision](docs/decisions/012-fixed-yaml-core.md).

JSON file inputs now reject malformed UTF-8 before parsing or evaluation, including
query descriptors, vector reports/context/query cases and loaded schemas. Encoding
failures are loader-level operational errors naming the input, not semantic query
failures. Migration readiness retains its existing fail-closed manual-resolution
result when loading fails.
Valid Unicode and existing JSON syntax/BOM behavior are unchanged; see the
[JSON-input decision](docs/decisions/013-strict-json-inputs.md).

Final YAML keep-chomp values retain their trailing newlines through frontmatter
reading and scaffold serialization. The fixture checker also retains the final
content newline in classified YAML examples. Delimiters, body handling, clipping
and stripping are unchanged; see the
[terminal-newline decision](docs/decisions/015-terminal-yaml-newlines.md).

Malformed extension declarations retain their well-formed identifier/version
entries in `required_extensions`, including unsupported exact contracts. Invalid
entries receive separate findings; evaluation stays incomplete even when those
findings are suppressed. An invalid container contributes an empty map. The
adapter leaves `evaluated_extensions` empty and blocks model-dependent queries
and system operations until the declaration is repaired, without rewriting it.
See the specification's [validation report contract](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/conformance-and-roadmap.md#validation-reports)
for the portable report rules.

Artifact shape validation does not treat native YAML sets or ordered maps as
empty structural objects. Its temporary JSON-shape projection leaves the parsed
model unchanged, including tagged values in opaque vendor metadata and
unconstrained default/constant positions. The specification fixture checker uses
the same shape treatment, with cross-repository parity tests; both projections use an
iterative worklist for deep opaque graphs. Invalid schema shapes still block
dependent queries when their displayed findings are suppressed. See the
[checker-parity decision](docs/decisions/009-yaml-shape-checker-parity.md).

The shared schema now enforces the existing scalar-only `allowed_values` shape.
Malformed object and sequence entries produce shape diagnostics without invoking
object equality, including authored `valueOf`/`toString` keys and cyclic aliases.
Scalar type compatibility and normalized equality remain semantic checks; source
bytes and opaque values are not rewritten. See the
[allowed-value boundary decision](docs/decisions/010-scalar-allowed-values.md).

Note-link checks follow declared object fields and list items at every depth.
Existence and target restrictions apply to stored leaves, not values supplied
by defaults. Findings use dotted field names without list indices. Nested links
do not become typed relationships, and malformed scalar/list containers cannot
create relationship instances.

The direct `parseNoteLink` API retains its exact `raw` input and optional authored
`anchor`/`displayText` components. Missing components are omitted; explicit empty
ones remain empty strings. These are lexical strings, not rendered labels or
classified anchors. The pinned
Marked source-capture seam is guarded and covered by escaped/nested label,
code-span, angle-destination, title and line-ending regressions. Body extraction
adds an exact `source` span with zero-based UTF-16 `start`/exclusive `end` offsets
into the supplied body. Its `source.raw` retains original line endings and
intervening container prefixes, while `raw` remains logical inline Markdown.
Collection models retain original body line endings without rewriting files.
HTML-contained links no longer undergo character replacement during extraction.
The dedicated lexer preserves link/code masks while avoiding quadratic HTML-tag
masking. See the [source-preservation decision](docs/decisions/003-note-link-source-preservation.md)
for pinned dependency seams, and the [body-span decision](docs/decisions/004-body-link-source-spans.md)
for mapping, escaping corrections and original block-boundary handling.
Markdown destinations now process escapes and character references before scheme
classification, fragment separation and one target percent-decoding pass. This
prevents entity-encoded external URLs from creating note relationships. Authored
components and wikilink spelling remain unchanged; see the
[destination-decoding decision](docs/decisions/005-markdown-destination-decoding.md).
In a wikilink, `\|` separates the display text as `|` does, because `|` ends a cell of a table. A rename keeps
the separator that the link has; see the [decision about links in tables](docs/decisions/091-links-in-tables.md).
A link that is all of a footnote, as in `[^1]: [[Note]]`, is a link of the body like each other one. A definition with a path, as in
`[r]: ../Note.md`, is none; see the [decision about footnotes](docs/decisions/098-footnote-links.md).
`inspectBodyLinks` additionally retains located failures for malformed percent
triplets in targets/fragments. Invalid links cannot create graph edges or unlock
dependent queries through diagnostic suppression. Managed-field syntax findings
use `invalid_note_link` without a duplicate generic field-format error; independent
field constraints remain checked. See the [diagnostic decision](docs/decisions/006-note-link-diagnostics.md).
Shared RFC 3986 checks now validate URI fields and pre-fragment Markdown targets
without repairing characters or changing source strings. Authorities, percent
triplets and component-specific punctuation follow generic URI syntax; no DNS or
transport policy is inferred. See the [URI syntax decision](docs/decisions/007-rfc-uri-syntax.md).
URI fields retain fragments under the clarified RFC 3986 `URI` grammar.
Internal Markdown target/anchor octets instead decode strictly as UTF-8, with
undecodable values reported as `invalid_note_link` under `NL-11`.
`interpretNoteLinkAnchor` supplies a decoded heading/block value while existing
`anchor`, `raw`, and physical source spans retain authored spelling. It performs
no target-anchor lookup. See the [Unicode-component decision](docs/decisions/016-unicode-note-link-components.md).
Markdown anchors must now be RFC 3986 percent encoded before decoding, except for
one leading `^` block marker; raw Unicode, spaces and forbidden punctuation are
NL-6 failures. See the [anchor-encoding decision](docs/decisions/017-markdown-anchor-encoding.md).
Storage contracts may omit `note_name_pattern` for an author-chosen free name,
optionally constrained by `note_name_regex`; `checkStoragePath` validates it
between the resolved affixes. See the [free-name decision](docs/decisions/018-free-note-names.md).
A prefix or suffix may be `optional: true`; names carry it or not, writers omit
it unless asked, and the Core `title` falls back to the name part without the
affixes (`namePart`, `titleFallback`). See the
[optional-affix decision](docs/decisions/027-optional-affixes-and-name-part-title.md).
`note_folder: required | optional` stores a note in a folder named after its
name part, such as `Projects/Launch/Launch (Project).md`; writers keep an
optional folder on moves and re-typing. See the
[note-folder decision](docs/decisions/050-note-folders.md).
`edit` and `rename` move the rest of a note folder with its note when the note
moves to another folder of its own, rewriting links to every carried file;
`--only-note` moves the note alone, and the plan lists files left behind. See
the [note-folder-move decision](docs/decisions/051-note-folder-moves.md).
Under `typedmark:archive-markers`, `archive_markers` in `typedmark.md` archive
a note that stores no `archived` by its folder or stored frontmatter; the
archive storage still checks its path, and writers store `archived: true` only
when a move takes the note out of every marker. See the
[archive-marker decision](docs/decisions/055-archive-markers.md).
Automation artifacts accept `add_list_item`, `remove_list_item` and
`set_field.only_if_empty`; list-item targets must be assignable list fields. See
the [list-item decision](docs/decisions/019-list-item-actions.md).
Automation rules may also remove a stored value with `unset_field` and target
notes with `empty` and ordering `when` predicates (`less_than`, `greater_than`,
…). See the [field-removal decision](docs/decisions/028-unset-field-and-when-predicates.md).
Board views may declare swimlanes (`presentation.board.lanes`), note types list
creation `inputs`, results may carry `fix` advice, and relationship predicates
can bind to the note containing an expansion (`context_note: true`). See
decisions [029](docs/decisions/029-board-swimlanes.md),
[030](docs/decisions/030-creation-inputs.md),
[031](docs/decisions/031-validation-fixes.md) and
[032](docs/decisions/032-context-note-queries.md).
Date-part fields (`from_date`) derive a periodic note's year, quarter, month or
week from its date; boards may be `writable` with a numeric `rank`; and
`effective-schema <collection> <note-type>` exports one type's
resolved contract with field origins. See decisions
[033](docs/decisions/033-date-part-fields.md),
[034](docs/decisions/034-writable-boards.md) and
[035](docs/decisions/035-effective-schema-export.md).
Periodic notes link to their enclosing period notes with a `from_date` or
`computed` name rendered by a `self_field` expansion, with no new rule. See
the [period-links decision](docs/decisions/036-period-note-links.md).
Saved views may use `layout: tree` over a projected parent link, with
`context: ancestors` and writable parent moves; `arrangeTree`, `viewTree` and
`treeMove` implement the arrangement and moves. See the
[tree-views decision](docs/decisions/037-tree-views.md).
Calendar views plot one or more date dimensions and timeline views draw spans
from a start to an optional end, both with opt-in backlogs and writable date
moves (`arrangeCalendar`, `arrangeTimeline`, `calendarMove`, `timelineMove`).
See the [calendar decision](docs/decisions/038-calendar-and-timeline-views.md).
Tree views may roll estimates and progress up from children
(`tree.rollups`: sum, min, max, count, weighted mean, `done_value`), display
only (`rollUp`, `viewRollups`). See the
[rollups decision](docs/decisions/039-tree-rollups.md).
Trees over a list of parent links are writable too: `treeListMove` moves one
occurrence by putting the new parent's link in the old parent's slot. See the
[list-parent moves decision](docs/decisions/041-list-parent-tree-moves.md).
A tree's parent may also be a `mapped_field`, so each note type reads its own
parent field, as in goals, projects and tasks. See the
[mapped tree parent decision](docs/decisions/047-mapped-tree-parent.md).
Queries may return one read-only row per checklist item with `rows: items`
(`typedmark:items`): `item` predicates and projections read each item's text,
status, line, nesting and heading. See the
[task-items decision](docs/decisions/043-task-items.md).
Item rows also expose `links`, the notes an item links to, so a query can list
the items that mention a project. See the
[item-links decision](docs/decisions/045-item-links.md).
A note whose own values or links cannot be resolved no longer fails a query:
it is left out and listed in `skipped`, and views say how many notes were left
out. See the [skip decision](docs/decisions/046-skip-nonconforming-notes.md).
Each left-out note also carries its reasons in `skipped_details`, and the `view`
notice shows the first one. See the
[skipped-reasons decision](docs/decisions/052-skipped-reasons.md).
A note whose frontmatter cannot be parsed keeps its parser finding as the
reason, also when `validation_defaults` lowers it to `warn` or `info`. See the
[frontmatter-reasons decision](docs/decisions/053-frontmatter-skip-reasons.md).
A note whose frontmatter cannot be parsed and whose type therefore cannot be
known is listed in `unreadable` when it lies in a storage folder of an admitted
type, and views say how many. See the
[unreadable-notes decision](docs/decisions/056-unreadable-notes.md).
A view also names the notes without a type in the storage folders of its types. See
the [repair decision](docs/decisions/070-findings-that-help-a-repair.md).
A note-type schema of the wrong shape cites `NTS-23`, and only a name that differs
from its file cites `NTS-4`. See the
[schema-shape decision](docs/decisions/057-schema-shape-rule.md).
A field declared in an `object.fields` mapping may use lower camel case, such
as the `startTime` and `endTime` keys of TaskNotes time entries; top-level
names stay snake case. See the
[object-child-names decision](docs/decisions/054-object-child-names.md).
`typedmark view <collection> <view-id> [--format text|json]`
prints a saved view read-only: tables, lists, cards, boards with lanes and rank,
trees with context rows and rollups, calendars, timelines and item rows. See the
[view-command decision](docs/decisions/044-view-command.md).
Evaluations share one relationship graph per collection model, so a view over
thousands of notes prints in seconds. See the
[view performance decision](docs/decisions/048-view-performance.md).
Name, id and alias links resolve through an index built once per collection
model. See the [link name index decision](docs/decisions/049-link-name-index.md).
Writes follow the optional Edits and Renames contract: `edit` and `rename` keep
untouched frontmatter text, rewrite every link that reached a moved note, and
re-file notes whose storage reads an edited value. See the
[edits decision](docs/decisions/040-edits-and-renames.md).
`edit` also keeps the other side of an `inverse` field in step: notes that a link
leaves lose their back-link, notes that it reaches gain one, and the plan lists both.
See the [inverse-link decision](docs/decisions/062-inverse-links-on-edit.md).
The report of `edit` and `rename` lists the errors and warnings that the change adds
to the collection, in the preview too. They do not stop the write.
`edit`, `rename`, and `retype` also store the derived fields and refresh `updated_at`, also of a note that moves with another one. They stop
before a change of an `immutable` value, and the plan names the canvases and bases that still
have the old place of a note. Before line `0.5`, the format does not resolve a link such as `[[Name.md]]`, so the plan also names a note
with such a link when it opens another file after the change. The same holds, in each line, for a link in `render.item` of an expansion, and in a
marker that is none because it is in a list item, a quote, or a table. See the
[completed-values decision](docs/decisions/074-values-that-a-write-completes.md).
`edit`, `rename`, and `retype` also refresh each `auto` expansion that the change makes stale. The
plan names it in `refreshed`, and in `notEvaluated` when it has no new text. The link of a `note_field` expansion follows its note like each other
link. See the [refresh decision](docs/decisions/076-create-and-refresh.md).
`typedmark set-item <collection> <note-path> --line <line> --digest <digest> [--status <character>] [--checked true|false]
[--write]` changes the character between the brackets of one checklist item. `view --format json` gives the `path`, `line`, and
`digest` of each row of items, and `writable` says which columns a person may change through the view. A row with `read_only` is a copy in an
expansion, so its item changes only in its own note. Without `--write`, the command prints the `files` that change and their `diff`. When the note
has another text by now, nothing is written, and `unresolved` has the rule `ITM-22`: make the view again. See the
[decision about edition 0.5.0](docs/decisions/092-edition-0.5.0.md).
`typedmark move <collection> <view-id> <note-path> --digest <digest> <place> [--write]` moves one row of a view with
`writable: true`. `view --format json` says in `moves` what the layout is, and gives the `digest` of each row that can move. The place is
`--column <value>` in a board, where `null` is the column without a value, with `--before <note>`, `--after <note>`, `--first`, or `--last` when
the board has a rank, and `--lane <value>` to check the lane of the card; `--under <note>` or
`--root` in a tree, with `--from <note>` for a row that is under another one now; `--day <day>` or `--backlog` with
`--dimension <column>` in a calendar; and `--shift <days>`, `--start <day>`, `--end <day>`, or `--backlog` in a timeline. The move is an edit
of the note, so everything that `edit` does follows. When the row is not where the request says, nothing is written, and `unresolved` has the
rule `CM-421`: make the view again. See the [decision about moves](docs/decisions/093-moves-in-a-view.md).
`typedmark capture <collection> <note-path> --text <text>|--file <file> [--heading <heading>] [--add-heading] [--digest <digest>] [--write]` adds text at
the end of the section of a heading. Without `--heading`, the type of the note says where. `--add-heading` adds a heading that the type does not
name. Text that Markdown would read as a part of the text around it is refused, and so is a heading in a quote or a list item. `digest` in the
answer names the text of the note that the plan read, and `--digest` takes it back.
`typedmark delete <collection> <note-path> [--digest <digest>] [--accept <list>] [--write]` removes the file of a note, and its link from each
`inverse` field of another note. Every other link to it stays. `left.links` names them, `leftBehind` the other files in the folder of the note, and
`notRewritten` the canvases, bases, templates, and views that name it, and the notes whose link only a program such as Obsidian opens. While one of
them has an entry, the rule `ER-38` refuses the deletion, until `--accept` gives back `left.accept`, which names the list and the text of the note.
When one of them changed since then, the deletion is refused. When nothing stays behind, `--digest` with the `digest` of the answer does the same. To only mark a note as deleted, use `edit --set deleted=true`.
See the [decision about both](docs/decisions/096-delete-and-capture.md).
`typedmark create <collection> <note-type> [--set field=yaml]... [--name <name>]
[--write]` creates one note from its type: its path, values, template, and
headings, and the other side of its links. Without `--write` it prints the plan. `needs`
lists the values to give or to correct, with what each one must meet, and `exists` names the note
that has the path already. See the
[creation decision](docs/decisions/076-create-and-refresh.md#one-new-note-from-its-type).
In `create`, `edit`, and `retype`, `--set` takes the text of a `text` or `link` field as it is, so it
needs no YAML quotes: `--set "title=Call Ana: part two"`, `--set "title=# 1"`, `--set "project=[[Launch]]"`.
Nothing after the `=`, `null`, and `~` mean no value, and `--set 'title="null"'` gives the word. Every
other field takes YAML, so a link in a list keeps its quotes: `--set 'attendees=["[[Ana]]"]'`. When the type
of a field is not known, because its schema has a problem or does not declare it, only a plain word, a text in
quotes, `null`, or nothing is taken, and the plan refuses each other text. When `edit` changes the type of the
note, the fields of the new type decide how each value is read. Each
command reads, compares, and writes an integer above 2^53 with all of its digits. See the
[integers decision](docs/decisions/083-exact-integers.md).
`edit` and `rename` also change one item of a list, and keep the others: `--add tags=urgent`,
`--remove "attendees=[[Ana]]"`. Each option takes one item, without quotes for a text or a link, and
can be repeated. `noEffect` in the plan names an item that the list already has, or does not have, or that is given twice.
`typedmark repair <collection> [--note <note>] [--type <note-type>]
[--rule <rule-id>]... [--field <field>] [--tag <tag>] [--skip <note-path>]... [--write]` applies the fixes that `validate` shows in
`fix`, all in one change: mandatory tags, constant and derived values, a null that must go, and notes in a
wrong place, with the links to them. Without `--write` it prints the plan. `repairs` lists what it does,
`skipped` what it leaves out and why, and `left` what still has a fix after it. A fix that has no free
place, or that would bring a new error, is in `skipped`, and the other ones are done. A note in `--skip` is
not repaired itself, and can still move with a note that it depends on. A rule in `--rule` that has no fix
gives an empty repair. `--note`, `--rule`, `--field`, and, for a missing tag, `--tag` choose one finding. See the
[repairs decision](docs/decisions/084-repairs.md).
`typedmark refresh <collection> [--note <note>] [--expansion <id>] [--write]` gives an outdated expansion its current text:
one, all of a note, or all of the collection. It takes the modes `auto` and `manual`. An expansion with the mode `once` or `once_and_eject` stays. `repair` never does this, because a text that a
person wrote between the markers is lost. So without `--write` the command prints the `diff` of each file. `notEvaluated` names an expansion that gets no new text, with the
reason. The refresh changes nothing else in a note, also not `updated_at` (`MN-303`). See the
[refresh decision](docs/decisions/094-refresh-interruptions-and-links.md#an-outdated-expansion).
`typedmark rename-metadata <collection> <new-name> [--write]` gives the metadata directory
another name: the folder with everything in it, and `metadata_directory` in `typedmark.md`. Obsidian and some sync tools
leave out a folder whose name starts with a dot, so `typedmark` shows the types there, and `.typedmark` hides them again.
Without `--write` it prints the plan. No link is rewritten, because the format resolves none into this directory. `notRewritten`
lists each note, canvas, and base with a link to the old place. For the default `.typedmark`, the key goes away, or
stays when it has a comment. A later `update` or `add` needs a system whose metadata directory has the same name. See the
[metadata-directory decision](docs/decisions/090-name-of-the-metadata-directory.md).
In these commands, a value that is not YAML and a field that is given twice end with exit code 2.
In every command, so do an option that the command does not have, an option without its value, an
option with one value that is given twice, and an argument too much. One line says which one, with the
option that is near. The value of an option is the next argument, as in `--set status=done`, or follows a `=`, as in `--set=status=done`.
A value that starts with `--` needs the `=`: `--text=---`. A path is written with `./` then: `--note ./--x.md`. As a note or a target,
a path that starts with `--` is written the same way, or goes after a separate `--` at the end:
`typedmark rename <collection> -- --old.md new.md`. All options go before that `--`.
PowerShell takes a plain `--` away from an installed command, so write `./` there.
See the [options decision](docs/decisions/079-options-and-rare-inputs.md).
Every writer keeps the name that a note has on the disk, in NFC or NFD: see the [names-on-disk decision](docs/decisions/067-names-on-disk.md).
`create`, `edit`, `set-item`, `move`, `capture`, `delete`, `rename`, `retype`, `repair`, `refresh`, `rename-metadata`, `update`, `upgrade`, `add`, and `adopt` write everything or nothing. If a process
stops in the middle, the next writer refuses to start, and
`typedmark update <collection> --recover` puts the old files back. It also does so for a write that an app
in a vault did not end, and `half` then names each note in which that write stopped in the middle of the text. When that
write was complete, the new files stay, and the answer has `complete`. While another
device writes in a synced folder, each writer says so and waits for it. A plan stops when
a note would leave the collection. See the [safe-writes decision](docs/decisions/068-safe-writes.md).
A write also stops when the collection is not as its plan read it any more, for example because
another process created a note at the same time. Then run the command again. See the
[decision about the collection as planned](docs/decisions/078-the-collection-as-planned.md).
`describe` and `read` answer without a change to any file. `describe` takes `--language <tag>` for its
labels and descriptions. In `read` and in `validate --note <note>`, `<note>` is a path, with or without
`.md`, or an id, a file name, or an alias of one note. `read` gives `stored`, the frontmatter of the file,
and `effective`, the values that count and that the file does not show. A number of the file is a JSON
number there, and is text only in these cases:

- An integer that a JSON number writes with other digits, as most integers above 2^53. The text has the
  decimal digits, also for `0x` and `0o`: `9007199254740993` is text, and `9007199254740992` is a number.
- A number with a point or an exponent whose digits a JSON number does not keep, such as
  `0.12345678901234567890`, `1e400`, and `1e-400`. The text has the characters of the file. Only zeros at
  the end or another notation do not count: `1.50` is the number `1.5`, and `1e3` is `1000`.
- `.inf`, `-.inf`, and `.nan`, which are `"Infinity"`, `"-Infinity"`, and `"NaN"`.

A text can thus be a number of the file. `numbers_as_text` lists the fields with such a number, and is
absent when there is none: `size`, `sizes` for a number in a list, `box.size` for one in an object.
The JSON of `query` and `view` writes an integer in the same way, and its `numbers_as_text` lists the columns.
`validate --note` prints the findings of one note. It fails with a `problem` when the note, or a part of the
collection, could not be checked. `validate --summary` prints the number of findings for each problem with a few paths. Both
check the complete collection and give its result under `collection`. The functions are in `src/read.ts`.
See the [read-commands decision](docs/decisions/077-read-commands.md).
In every command, a missing folder, a wrong `--schemas`, an unreadable file, and an unknown name give one
line of JSON with `message` on standard error, and exit code 1. Wrong arguments give exit code 2.
A note or a template whose body has more than 500 quotes and list items inside each other gives such a line of JSON
too, with its path in `paths` and exit code 1, because its links cannot be read safely. Frontmatter with more than 100
mappings and lists inside each other is a finding of its note. When `typedmark.md` cannot be used, the plan
of `create`, `edit`, `rename`, and `retype` says so in `unresolved`. A YAML value that holds itself, behind
an alias, keeps its text in `edit` and `rename`, and an answer shows `(this value holds itself)` in its place.
See the [decision about rare inputs](docs/decisions/079-options-and-rare-inputs.md).
The tooling implements five specification lines: `0.1` up to `0.1.2`, `0.2` up to
`0.2.0`, `0.3` up to `0.3.0`, which has the rules of `0.2`, `0.4` up to `0.4.0`, and `0.5` up to `0.5.0`. A collection can hold
artifacts of several lines, and the version of each artifact decides which rules apply to
it. `upgrade` raises the versions of a collection or a system to `0.5.0`, changes nothing
else, and stops when the collection would get a new error. `links` in its plan has each link that reaches another file after the upgrade, such as
`[[Name.md]]` when one note has this alias and another one this file name. `update` and `add` list the links that they turn in the same way, because they can raise
a type too. So `upgrade` can come before an update or after it. See the [decision about these links](docs/decisions/094-refresh-interruptions-and-links.md#links-that-an-update-turns). The JSON Schemas of
edition `0.5.0`, which come with the command, serve every line. See the [line 0.2 decision](docs/decisions/071-line-0.2.md)
and the [translations decision](docs/decisions/073-translations.md).
A type of line `0.4` can file its notes under `{title:safe}`, which gives `Dune: Part Two`
the name `Dune - Part Two.md`. See the [safe-names decision](docs/decisions/075-safe-names.md).
In line `0.5`, `[[Name.md]]` is a link to the note `Name`, a view can let a person change the status of an item, and a collection
keeps its own `metadata_directory` when a system with another one is updated or added. See the [decision about edition 0.5.0](docs/decisions/092-edition-0.5.0.md).
Relationships now have four kinds (`belongs_to`, `related_to`, `contains`,
`depends_on`), one field per kind and target type, optional `inverse` fields
whose one-sided links are `inverse_mismatch` warnings, and acyclic dependencies.
Heading entries can carry descriptions and a `capture_h2`; automation `when`
predicates accept `older_than`. See the
[typed-relationships decision](docs/decisions/020-typed-relationships-and-osk-features.md).
Status fields can declare lifecycle `states` (done, outcome, role) that
automations test with `state`, `to_state` and `from_state` predicates. See the
[lifecycle-states decision](docs/decisions/021-lifecycle-states.md).
`set_field.value_from` (`trigger_date` / `trigger_datetime`) must target a field
of the matching temporal type. See the
[trigger-relative values decision](docs/decisions/022-trigger-relative-values.md).

The inline lexer is now extraction-only: emphasis delimiters remain text, while
link, escape, code-span and HTML tokenization stay active. Rendering-mask work and
redundant extension-start scans no longer make escaped prose quadratic. This also
corrects astral-symbol mask truncation and false code boundaries without changing
source spans or URL/title unescaping. See the [inline-lexer decision](docs/decisions/008-extraction-only-inline-lexer.md).

Unknown-field findings retain their severity policy and authored names. Logical
field contexts omit list positions; names that cannot be represented by the
report's dotted-path grammar remain in the message without optional `field`
metadata. This does not rename properties or discard findings.

The optional library `referenceEdition` parameter is the edition of a conformance suite. A
report names it when a collection declares a newer version of that line, or nothing usable.
It overrides no declared version, and throws `RangeError` for an edition that is not
implemented. `bun run conformance` takes it from the vectors, or from `--edition`. Expected conformance reports do not
select this parameter or the actual report edition.

Conformance vectors can include the specification repository's non-normative
`vector.json` negotiation context. Unsupported cases check advertised exact
capabilities; deliberately disabled cases explicitly record the excluded
capabilities. Unmet preconditions are reported as not run. Requirements come
from the collection, and expected findings cannot select evaluation scope.

The adapter checks the standard Views/Queries and Expansion/Expressions
dependency declarations and requires Reuse for inheritance, property sets,
and conditions. Standalone Queries and the bounded Systems adapter are
implemented. Capability discovery lists standalone query execution under
`operations` and collection-validation support under `extensions`. Collection
validation now also implements Queries and Views for datasets, saved views,
and their embedded queries over supported note models. Reuse, Expressions, and
Content Expansion, Authoring declarations, Template Tracking, and Automation
artifact validation are implemented. Writer and executor capabilities remain separate.

## MCP server

`typedmark mcp <collection>` serves one collection to an AI assistant over the Model Context Protocol. An MCP client starts
the server itself. Most clients take a configuration like this one, with the absolute path of the collection:

```json
{
  "mcpServers": {
    "typedmark": {
      "command": "typedmark",
      "args": ["mcp", "/path/to/collection"]
    }
  }
}
```

The [server documentation](docs/mcp.md#start-the-server) has the form for a client that does not find the command, and the one for a clone.

The server has two tools. `search` finds an operation, and `execute` runs JavaScript that calls the operations
and returns only what the assistant needs. The server is read-only. Add `"--write"` to `args` to let it write. A
change is then still a plan first, and a second call writes it.
The same document has the operations and the limits. See also the
[server decision](docs/decisions/080-mcp-server.md).

## Translations

A collection can show its labels and descriptions in other languages
(`typedmark:translations`). The schemas and views stay as they are, so a system can be
translated and still take its next release without a conflict. Stored values are never
translated.

To make a French translation file:

1. Declare the contract in `typedmark.md`:

   ```yaml
   extensions:
     typedmark:translations: 0.1.0
   ```

2. List what is needed. `missing` has each text without a translation and the files that
   have it, `unmatched` has the entries that no longer match a text, and `problems` says
   why a file is not used.

   ```sh
   typedmark translations <collection> --language fr
   ```

3. Write `.typedmark/translations/my-fr.md`. The file name equals `translation`, and each
   `text` is the text exactly as the list has it:

   ```yaml
   ---
   specification_version: 0.5.0
   translation: my-fr
   locale: fr
   texts:
     - text: Task
       translation: Tâche
     - text: due_on
       translation: Échéance
   ---
   ```

4. Check the file with `validate`, and look at a view with `--language`:

   ```sh
   typedmark view <collection> <view-id> --language fr-BE
   ```

A request for `fr-BE` uses the `fr-BE` files first, then the `fr` files, then the text of
the author. When two files of one language have the same text, the first `translation` in
code point order wins, so `0-fr` changes one word of `garden-fr` without editing it.

## Query pilot

`queryCollection` in `src/query.ts` evaluates portable queries over effective
concrete note models. It supports boolean, path, field, and relationship
predicates; direct and converted projections; ordering, limiting, and grouping.
It reads the files into memory two times and rejects a change between both.
Model construction and query evaluation use these bytes. A program that asks
again and again can keep a collection open: see the
[open-collection decision](docs/decisions/081-open-collection.md).

Results contain `evaluation`, ordered `rows`, per-column `provenance`, and
optional `groups`. Provenance's `source_backed` classification is informational
and grants no write permission. `QueryError.rule_id` identifies semantic
failures; operational errors remain distinct. The CLI writes results to stdout
and semantic errors to stderr.

Queries distinguish effective-value predicates from stored-presence tests and
stored-value projections under the existing specification. Unsupported model
dependencies such as disabled Reuse or Expressions prevent evaluation of the
affected notes. Unrelated optional contracts do not block a Core query. Query
`evaluation` describes the operation's interpretation; collection conformance
and unsupported required extensions remain in the separate validation report.
No missing clock or random values are generated, and no source is rewritten.

A field that a note leaves out, and that has a default, has three answers, and each one
follows its rule. A comparison such as `equals` uses the effective value, which is the
default (`CM-331`, `FDR-120`). `exists` says whether the file has the field (`CM-388`). A
column gives the value of the file, so it is null (`CM-365`). To show the default, `read`
has it in `effective`, and a board puts the note in the column of the default (`CM-623`).

A query that breaks its JSON Schema gets one short message with the place, such as
`where.predicates[1].operator`, and the allowed values. See the
[query-shape decision](docs/decisions/082-query-shape.md).

The `query-pilot-valid` golden vector runs six cases, comparing normalized
evaluation, rows, groups, and expected failure rules. Provenance remains in the
actual evidence and has separate regression coverage. This implements the
standalone query pilot toward B4 in specification issue #123.

## Dataset and view validation

Validation evaluates each dataset query once against the captured collection
model, checks its common column definitions and row identity, and reuses that
result for referring views. Saved views also support embedded queries, with
version, presentation-column, and typed board-value checks. Findings use the
owning dataset/view path and rule identifiers.

`views-valid` and `views-invalid` exercise complete supported-contract reports
and semantic failures. Validation stays incomplete when a required query/model
dependency is unavailable or queries belong to an unsupported body contract;
it does not turn unavailable interpretation into invalid dataset content.
Unsupported and deliberately limited contracts remain visible in reports.
Content-expansion query surfaces reuse those interpreted results. Broader
optional-contract coverage remains open. No validator renders a UI, rewrites
artifacts, or edits notes.

## Reusable schemas

Validation, queries, datasets, and views share the same effective schema map.
Composition applies collection-default property sets, abstract contributions,
field removal, concrete opt-in sets, and local definitions in specification
order. Fields and top-level inherited metadata use whole replacement; local
identity and specification versions are never inherited. Omission defaults are
expanded after composition, without writing them into source files.

Conditional constraints compare effective values but test stored presence.
Every matching rule applies, including conflict diagnostics. Abstract
relationship targets count concrete descendants, assigning each instance to
the most specific declared target. Unused property sets are validated too.

The resolver caches pre-default contributions and traverses ancestry
iteratively. Invalid dependencies remain distinct from unavailable versions or
disabled contracts, so dependent queries cannot silently use a partial model.
Newer compatible source editions retain incomplete best-effort evaluation.
The `reuse-composition-valid` and `reuse-conditions-invalid` golden vectors
cover positive composition and conditional failures; regression tests cover
deep chains, exclusions, references, versions, and relationship cardinality.

## Adapter boundary

Template Tracking validates source-preserving markers and receipt state, then
classifies each structurally valid region against its stored baseline, note,
and canonical template digests. Digests normalize line endings only. Note-owned
prose and template frontmatter do not determine drift; unavailable canonical
sources are never mistaken for removed regions. Validation never enrolls notes,
refreshes regions, detaches content, or rewrites receipts.

Authoring validation recognizes immutable declarations and ULID, random, and
sequence generators in composed and nested fields. It checks their declared
shapes and provably incompatible output lengths or finite value constraints.
It never executes a generator or infers past immutability from one snapshot;
stored values remain governed by their declared types and constraints. Disabled
Authoring prevents affected model consumers from claiming full interpretation.

Automation validation checks artifact shape, scope and creation references,
predicate syntax, effective field assignments, protected fields, tag policies,
and managed storage-path compatibility. It never matches or executes events,
obtains schedule instants, stages action effects, or deletes notes. Discovery
advertises `typedmark:automation` only under collection-validation extensions;
no automation execution capability is advertised under `operations`.

Content expansions are checked in managed and untyped note bodies and referenced
templates. Marker grammar uses the CommonMark code-block boundary; auto/manual
regions are compared with current field, relationship, query, dataset, view, or
file sources. Completed once regions never obtain a fresh clock or re-evaluate
source values; pending templates are checked without materialization. Source
values preserve stored presence and per-row numeric definitions. Refreshing,
ejecting, scheduling, and propagation remain separate write operations.

Expressions use a shared deterministic text-template parser with only named
text references and the specified Unicode case transforms. Computed fields
are validated against materialized non-computed sibling values after schema
composition. Stored mismatches and unusable dependencies are findings; computed
values are never silently written or substituted into the read-only model.
Omitted nullable fields keep the normal null fallback, and disabled Expressions
block affected query models, including unrecognized nested constructs.

Library callers use `validateCollection` from `src/folder.ts`, discover
contracts with `getCapabilities`, and compare or run vectors through
`src/adapter.ts`. Operational failures throw; they are never converted into an
empty validation report.

A program without Node or a folder, such as an editor on a phone, uses `src/engine.ts`. It
gets the files as bytes and the JSON Schemas as data. It reads, and it plans what `create`,
`edit`, `set-item`, `move`, `capture`, `delete`, `rename`, `repair`, `refresh`, `retype`, `rename-metadata`, and `suggest-types` write: a planner takes a reading, from
`OpenCollection.reading` in memory or from `readingOf` in `src/folder.ts` for a folder. `exportEffectiveSchema` and `hintsOf` say what a form has to know of a type, and `resolveNoteLink` which note a link reaches. `changeOf`
gives the files of a plan with their old and new bytes, `VaultWriter` writes such a change through the files of an app, such as
Obsidian, and puts the old files back after a stop, and `src/folder-writes.ts` writes a plan to a
folder. After a stop, `VaultWriter.look` names in `files` each file that goes back, with its place before the write and now, and each new one that goes away.
See the [decision about interrupted writes](docs/decisions/094-refresh-interruptions-and-links.md#the-files-of-an-interrupted-write). `bun run engine` bundles the entry for a browser and runs the golden vectors through the
bundle. See the [engine decision](docs/decisions/087-engine-without-node.md) the
[planner decision](docs/decisions/088-planners-on-files.md), and the [vault writer decision](docs/decisions/089-vault-writer.md).

Read-only Systems validation checks scaffold targets
against the resolved concrete schema inventory (`SCE-17`). Missing or abstract
targets are system findings; unavailable target contracts prevent a full Systems
evaluation claim. Strict version no-op readiness cannot bypass these findings
through diagnostic suppression. Validation does not create scaffold content.

`system_definition` validates published artifacts without reading existing notes;
use `both` to include current notes as well. Definition snapshots include metadata
and configuration, and imports also retain explicitly selected licensing files.
Unread metadata links fail operationally instead of appearing to be absent.
Count declarations are checked in every mode, but only note-reading modes enforce
actual counts. The importer strictly checks its completed target, so an
insufficient scaffold still cannot publish. See [validation target scope](docs/decisions/002-validation-target-scope.md).

Pending template sources receive static query, artifact, column, and internal-link
checks without evaluating source values. Dataset/view contracts are separate from
their live rows. Invalid mappings do not stop independent artifact checks; when
they leave existing notes uninterpreted, coverage remains incomplete even if the
mapping diagnostics are suppressed. A known-empty inventory can still be fully
interpreted as invalid.

Writer operations are intentionally out of scope until TypedMark defines a
separate writer capability. System instantiation is the narrow exception defined
by the system contract: it stages a new target, preserves the metadata artifacts,
removes the source's publishing identity, records composition provenance, and
validates the materialized collection before publishing the target directory.

Instantiation selects a scaffold override or the type's effective explicit,
conventional, or derived starter. It retains derived field omissions, fills
template placeholders from defaults and declared Core generators, and keeps
explicit caller nulls distinct. Mandatory tags are appended without removing
authored tags. Unique generated values reserve concrete values across the whole
scaffold before generation. Optional Authoring generators are not implemented by
this importer and cause an explicit failure when generation is needed. `create` has
the `sequence` generator, and asks for the value of the others.

A system's `typedmark.md` and its scaffold templates must be plain YAML data
(`SCE-159`): anchors, aliases, explicit tags such as `!!set`, and non-string keys
are reported on the system definition and refused on import (`SCE-160`). Plain
root `x_*` metadata is preserved exactly. This supersedes the earlier
[root-preservation decision](docs/decisions/014-root-yaml-preservation.md); see
the [plain system YAML decision](docs/decisions/023-plain-system-yaml.md).
`typedmark retype <collection> <note> --to <type>
[--accept <other-note>]... [--write]`
re-types a note without losing information: incompatible fields and forbidden
sections go to a `typedmark-preserved` block, and converting back restores
them. The rest of the note keeps its bytes. See the [re-typing decision](docs/decisions/024-note-retyping.md).
A re-typing that changes the note's path renames it through the edit planner,
rewriting every link to it. See the
[re-typing renames decision](docs/decisions/042-retype-renames.md).
Links of other notes keep their note. The plan stops, and names each other note that
would get an error or lose its link, until you change that note or pass
`--accept <note>`. See the
[other-notes decision](docs/decisions/064-retype-other-notes.md).
A note without a type gets its first one with the same command, and a note that has the type already
gets what it lacks: mandatory tags, required headings, constant and derived values, and its place. Nothing leaves the
note then. `--map old=new` gives a field the name that the type has, and `--set` a value that is missing.
See the [decision about notes that exist](docs/decisions/085-notes-that-exist.md).
`typedmark adopt <folder> --system <system>... --name <name> --description <text>
[--starters] [--write]` makes a folder with notes a collection. It writes
`typedmark.md` and the metadata directory, and changes no note. `notes` says how many notes have a type already, and
`findings` what they do not meet yet. After it, `suggest-types` proposes types, `retype` gives a
note its type, and `repair` puts the notes with a type in order. See the same
[decision](docs/decisions/085-notes-that-exist.md).
`typedmark update <collection> --from <old-system> --to <new-system>
[--source <other-system>]... [--write]` moves a collection to a newer
release of one source system; `--source` names each other one. It keeps local changes, migrates the notes from `history.md`, and prints
what needs a decision; nothing is written until every point is settled. See the
[collection updates decision](docs/decisions/058-collection-updates.md) and the
[several-sources decision](docs/decisions/061-update-several-sources.md).
`typedmark compose <target> --name <name> --description <text>
--source <system> --source <system>...` creates one collection
from several systems and reports every collision. It stops, and writes nothing,
when the sources need a decision. See the
[system composition decision](docs/decisions/059-system-composition.md).
`typedmark add <collection> --system <system> [--starters]
[--write]` adds a system to a collection that has notes. It keeps the files and
the types of the notes, adds the newly mandatory tags, and stops on every
difference until you choose. See the
[add-a-system decision](docs/decisions/060-add-a-system.md).
Storage placeholders `{field:name}` and `{field:folder}` place companion notes
beside the note a single link field points to, e.g.
`Projects/Launch/Decisions.md`. See the
[linked-note storage decision](docs/decisions/025-linked-note-storage.md).
`typedmark suggest-types <collection> [--write]` suggests
types for notes that associate with none, with reasons and a confidence; it
never affects conformance. `--write` adds `note_type` to the notes with a sure suggestion, when they then have no
error, and `skipped` names the other ones with the reason. See the
[type-suggestions decision](docs/decisions/026-type-suggestions.md).
Numeric and timestamp scalar text is retained beyond native Number/Date precision.
Highly shared source-root graphs can still exceed the reader's alias budget after
rewriting; these imports abort without publishing a target. This operability gap
remains open in the [plan audit](evidence/0.1.0/plan-audit.md).

Source validation, template reads, metadata copying, and preparation share one
captured snapshot. Import preserves the configuration body and conventional
licensing/attribution files even when note-discovery exclusions match them;
arbitrary legal-file discovery is not defined by the specification. Source and
destination cannot overlap, including through a junction alias. Files are staged
with exclusive creation, checked under strict validation, and published only
after the complete scaffold conforms. Instantiation migrates no existing
collection; `update` and `add` do, and `adopt` starts one in a folder that exists.

The [0.4.0 evidence](evidence/0.4.0/README.md) records the conformance of tooling 0.10.0,
the [0.3.0 evidence](evidence/0.3.0/README.md) that of tooling 0.9.0, and the [0.2.0 evidence](evidence/0.2.0/README.md) that of tooling 0.8.0. The checked-in [0.1.0 evidence](evidence/0.1.0/README.md) records the exact
specification and adapter revisions used for the current conformance run.
Each rule that the validator can report has a golden vector in the specification, or a
reason in `tests/rule-coverage.test.ts`. See the
[rule coverage decision](docs/decisions/065-rule-coverage.md). Where a finding and the text
did not agree, the text decided: see the
[findings decision](docs/decisions/066-findings-cite-the-text.md).
