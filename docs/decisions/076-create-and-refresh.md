# Refresh expansions, and create one note

Status: implements #103 and #94, 2026-12-27. The rules are `ER-28` to `ER-34` and `ER-47`
of specification 0.4.0, for the notes of every line. Extends the
[edits decision](040-edits-and-renames.md) and the
[inverse-link decision](062-inverse-links-on-edit.md).

## A write refreshes the expansions that it makes stale

- **The planner does it.** When `edit`, `rename`, or `retype` has a complete plan, the
  planner reads the collection with the planned files, and gives each `auto` expansion that
  the change made stale its current text (`ER-47`). The preview shows it, and the journal
  writes it with the rest. `src/expansion-refresh.ts` has the logic.
- **One evaluator.** The validator says what each expansion must show, also when the
  finding is turned off. The planner has no evaluation of its own.
- **Until nothing changes.** The text of one expansion can change what another one shows,
  so the collection is read again after each round. A chain settles in at most one round
  for each expansion, and there is no limit on its length. An expansion that reads its own
  text can settle too, for example a list that finds one more note in each round.
- **When it does not settle.** An expansion that does not settle gets back the text that it
  had, the plan says why, and the others go on. The first sign is a loop: the texts of all
  expansions come back to a state that they had before. A text that only grows has no such
  sign, and each round reads the whole collection. So this tool has three limits, for all
  expansions together:
  - **Rounds.** A chain gives in each round some expansion its first new text. Only the
    other rounds can go on without an end, and they are counted. There can be 40 of them,
    or 10,000 divided by the number of notes when that is less, but never less than 20.
    Then the expansion that changed most often stops. The next one gets half of the rounds.
    Until 0.23.0 there could be 100. A list of open items that shows its own note goes one
    level deeper in each round, and reading such nested items gets slower with each level, so a few
    small notes could take minutes.
  - **Growth.** From their third text on, the expansions can grow by 50,000 characters in
    total. A list of tasks that finds its own tasks can double in each round, or worse.
  - **Growth of a chain.** After the second round, all texts can grow by 500,000
    characters in total, also the ones that change for the first time.

  A limit can also stop an expansion that would settle. An example is a list that finds one
  more note in each round, for more rounds than the limit. It stays out of date, and the
  plan names it. The other example is what 40 rounds cost: a long chain of expansions that are all out of date
  at the start. Each round then brings only one of them to its last text. In a collection of up to 250 notes, about the
  first 40 are done, and in a large one the first 20. The reason in the plan says that
  the next [refresh](094-refresh-interruptions-and-links.md#an-outdated-expansion) goes on. A change at the start of a chain that was current has no such limit.
- **What stays.** An expansion that was stale before the change stays, and stays a finding.
  A `manual` or `once` expansion is never refreshed. A note that is written only for a
  refresh keeps its `updated_at` (`MN-303`).
- **Every note counts.** `ER-47` has no exception for a logically deleted note, or for a
  note without a type, so their expansions are refreshed too.
- **A text that breaks the note is not written.** A value can hold a code fence or a marker.
  When the markers of the note would be read in another way, the expansion stays as it was.
- **The cost.** A collection without an `auto` expansion is not read again.
  The rounds share the compiled JSON Schemas.
- **The link of a `note_field` follows its note.** Since edition 0.5.0, a writer rewrites it like a link in the body
  (`ER-49`). Before, no rule allowed it, and the plan only named such a link in `retargeted`. See the
  [decision about edition 0.5.0](092-edition-0.5.0.md).

The plan has `refreshed`, with the expansions per note, and `notEvaluated`, with a reason
for each expansion that has no new text. `notEvaluated` stays quiet when the change does
not matter:

- An expansion that breaks a rule has its own finding. It is named only when this change
  broke it.
- An expansion that needs a contract which this tool does not evaluate is named when its
  source can read what the change writes: its own note for `self_field` and `file`, the
  linked note for `note_field`, and any note for the other sources.
- An expansion that does not settle, or whose text would break its note, is always named.

## One new note from its type

- **`create` plans, and `--write` writes.** `src/create.ts` has `planCreate` and
  `applyCreate`. The plan is data, so a server or an editor can use the module as it is.
- **The values come first.** Each given value is stored as it is, also a title that the
  name does not show and a time that the tool would generate (`ER-28`). The importer of
  systems gives the rest: template, defaults, generators, and mandatory tags. A generated
  value differs from the values that the collection has (`FDR-75`), and a sequence goes on
  after the highest one (`FDR-73`).
- **A text needs no quotes** (#107). `--set` takes the characters of a `text` or `link` field
  as they are: a colon, a number, a bracket, or a `#` is part of the text. Only nothing,
  `null`, `~`, a text in quotes, and a block after `|` or `>` have their YAML meaning. A
  planner has the type of each field, so it takes the values also as a function of the
  fields. A caller with JSON values gives them directly. The items of a list keep the rules
  of YAML, because `[[Ana]]` can be a link or a list there. This holds for `create`, `edit`,
  and `retype`. `update --value` keeps YAML for every field.
- **The path follows from the values** (`NTS-148`). A derived value, a title that comes
  from the name, and a link back can change the path, so the plan repeats until they
  agree. After eight rounds it stops with a reason. When the folder reads a link that only
  another note has so far, the name of the new note is enough to find that link. When the
  folder reads a relative link of the note, each place where that link is right is tried.
  With two such places, the plan asks for the path from the root.
- **A note at the path is an answer.** The plan names it in `exists` and writes nothing.
  This also answers "open the note of today", without the values that a new note needs.
- **`needs` says what to give next.** It has the name, when the type leaves the name
  to its author, and the fields without a value. The declared `inputs` come first, in
  their order (`NTS-196`). `required` is false for an input that can stay empty. The
  validator finds the needs, so the severities of the collection count. For a derived
  field, the plan asks for its sources. A field with a wrong value is a need too, with what
  is wrong. A field that a condition wants empty has `must_be_empty`, and is not required.
  A name that the type does not accept is in `needs.name`, with its pattern. Each need has what the schema says about a value: the allowed values, also from
  a vocabulary, the format, the pattern, the bounds, and the fields of an object.
- **An integer keeps its digits,** also above 2^53, from `--set`, the template, a default, or a
  sequence (since [083](083-exact-integers.md)). A decimal with more digits than a number keeps,
  such as `9007199254740993.5`, stops the plan when the template or a default gives it.
- **A value that is written again keeps its digits** (`ER-1`, `RT-3`). A new link, a link
  back, or a new time in an object or a list writes the whole value again, and a re-typing
  writes the whole frontmatter. The planner takes the integers from the text of the note. A
  decimal with too many digits cannot be written again, so the plan stops there.
- **An expansion shows each digit of an integer** (`RHT-116`). In a field for numbers it shows the
  binary64 value, as `RHT-117` asks.
- **The body has its headings.** A required H2 that the template lacks goes to the place
  of `ER-41`, and the title becomes the H1 when the type asks for one (`ER-29`). The
  template keeps its text and its line endings, and tracked regions get their receipts
  (`RHT-201`).
- **Pending expansions get their text** in the same rounds as the refresh, by the same
  evaluator (`RHT-151`). One without a text stops the creation, because no note may keep a
  pending expansion (`RHT-162`).
- **The edit planner does the other notes.** It gets the collection without the note and
  the one with it. A link keeps the note that it reached, also when its name is not unique
  any more (`ER-33`). The links of the new note count as added (`ER-30`). A link that
  reached nothing and now reaches the new note gets its link back, or stops the creation
  when a field already holds another link (`ER-31`, `ER-32`).
- **Any new error stops the creation** (`ER-34`), on the note, on another note, or on an
  artifact. Warnings are in `findings`.

The text leaves some points open. There, the plan writes nothing and says why:

- A given link that the new note would take over because it has the same name. `ER-10`
  asks for a new link and `ER-28` for the given one. The plan names the link to give.
- A field that is given as null, while another note links to the new one through its
  inverse.
- A note whose link reached nothing and whose path reads that link. The creation gives its
  path error another rule, and this counts as a new error. Move that note first.
- A field that the type does not declare, unless the collection turned `unknown_field`
  down to `info` or `off`.

## Limits

- `update`, `add`, `upgrade`, and `compose` refresh nothing of their own. Only the notes
  that `update` moves go through the edit planner, so only those moves refresh expansions.
  A changed value or schema can leave a stale expansion there, and these commands stop on
  the error.
- A refresh can give a note an error, for example a duplicate heading. An edit reports it
  in `findings` and does not stop, because `ER-26` is about inverse links.
- Two writes that run at the same time do not see each other, because a write checks only
  the files that it changes. Two creations can get the same sequence number or `unique`
  value, and `validate` then reports it (`FDR-83`). A link can also reach another note than
  the plan says, for example when the other write adds a note with the same name.
- The generators `ulid` and `random` are not implemented. `create` asks for the value.
- An optional affix and an optional note folder are left out (`NTS-190`). The command has
  no option to ask for them.
- On a disk that keeps case apart, the plan does not say that a path differs from another
  one only in its case (`NTS-154`).
- A created note that is logically deleted gets no link back (`RHT-300`).
