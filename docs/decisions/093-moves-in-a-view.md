# Moves in a writable view

Status: 2026-12-31. Extends the decisions about [boards](034-writable-boards.md), [trees](037-tree-views.md), and [calendars and timelines](038-calendar-and-timeline-views.md), and the [edits decision](040-edits-and-renames.md).

A view with `writable: true` promises that a person can move a card, a branch, a day, or a span. The engine knew the value of each move and wrote none. This record says how it writes them.

## Decision

- **`planMove` plans one move, as an edit.** It takes the view, the path and the digest of the note, and the move, and gives a plan for `applyEdit`, `changeOf`, and `VaultWriter`. The values go through the planner of `edit`, so `updated_at`, derived values, the other side of a
  link, the place of the note, the `auto` expansions, and each refusal follow without code of their own. The command is `move`, and the operation of the MCP server is `move`.
- **A view says what can move.** `moves` has the layout of a writable view, and each row that can move has the `digest` of its note. A context row of a tree has none. `ranked` says that a card can have a place in its column, `ends` that a span has an end, `column` which date an entry of a calendar is, and `days` the days of a span.
  A view that is not writable gives the answer of before. A board can be `writable` since line 0.1, so the line of the view does not matter.
- **A view that is out of date has one rule.** Another digest, a row that is not in the view, and a parent, a neighbor, or a target that is not where the request says give the one reason `CM-421`, which the engine exports as `CHANGED_ROW`. The caller makes the view again. An interrupted write and a broken configuration come first, as for the
  status of an item. A view that cannot be shown throws, as `presentView` does.
- **The place that the row has already gives a plan without files.** No time changes. A note without the field is in the column of its default value, so a move to that column writes nothing. In line 0.1 such a note has no column, and the move writes the value.
- **A move writes only a valid value.** A move is a `set_field` or an `unset_field`, so an invalid value is refused with `MN-165`, and the removal of a field that cannot be empty with `MN-320`. That includes a link to a note whose type the field does not take.
  Everything else that the move makes worse, such as a field that the new status needs, is a finding in the answer and no refusal, as for `edit`.
- **A move in a board never changes the lane** (`CM-581`). The planned collection is read again where the lane can change, so a move is also refused when a derived value or the new place of the note would change the lane. So it is when a new rank would change the lane of another card, as on a board whose lanes show the rank. The unmapped column is no target, and a card in it can move out.
- **A rank is a whole number when one is between the neighbors** (`CM-578`, `CM-579`), and else the middle. A rank that fits the place already stays. A card without a place in the request goes behind the last card with a rank. A card that goes behind cards without a rank gives them one too, because they stand after all others without it.
- **A column without a free number gets new ranks in one plan** (`CM-580`): 1, 2, 3, and so on, or numbers inside `min` and `max`. Only the cards of that column and that lane change, and those without a rank behind the place stay without. `alsoSet` of `planEdit` takes these notes, so all of them are written or none. When the limits have no place for so many
  cards, the move is refused. So is each new rank on a board whose rank and column are one field (`CM-579`), because the card would go to another column.
- **A move in a tree changes one occurrence** (`CM-617`, `CM-618`). The request has the parent under which the row is now. The other items of a list of parents stay as they are written. The new link reaches the parent also for a reader that does not know the field (`ER-9`), so it can be a path.
- **A cycle over a note that the view does not show is a cycle** (`CM-595`). The filter of a view hides notes and not their links. The way up is looked for in all notes that are not logically deleted.
- **A date moves by days in the timezone of the collection** (`CM-606` to `CM-608`). The clock time and the form of the value stay. A time that the clock skips or repeats on the new day is refused.
- **`undo` has the values of before,** as one request for `planEdit` with the paths after the move. It has the fields that the move itself set, and `alsoSet` for new ranks. It brings values back, and not the quotes of a changed one, nor the comments of a removed field or of a list item that was replaced.

## Where the text does not decide

The careful reading is built, and each one is easy to change.

- A context row can be the new parent. The text forbids only to move one.
- A row at the root whose only link reaches nothing in the view gets the new parent instead of that link. A list keeps the link and gets one more item.
- A `datetime` that comes out of a backlog has no clock time to keep. It gets `T00:00`, and a new end `T23:59`, without an offset.
- In a timeline, a row leaves the backlog with a new start. A start after an end that is there is refused (`CM-607`).
- A move to a backlog that the view does not show is refused (`CM-600`, `CM-604`), and so is a place in a column of a board without a rank (`CM-444`).

## Limits

- One request moves one row. A new parent for several rows needs several plans.
- The value of a column, a parent, or a date must be a field of the note itself. The view is invalid otherwise, and says so before a move.
- When the neighbors have ranks above 2^53, a new number between them is not always found, and the column gets new ranks.

## Measurements

In a collection with 2,000 notes of 1.6 KB and the views of the released system `action-management`, a move takes 1.8 to 2.5 s in memory, and an edit of one field 1.2 to 1.4 s, on a Windows machine. The difference is the evaluation of the saved views, which showing a view needs too.

The planners of `edit`, `rename`, `retype`, and `set-item` give the same plans and the same bytes as before this change: 710 changes in memory on copies of real notes, in six collections of 60 notes that link to each other.

## Verification

- `tests/moves-board.test.ts`, `tests/moves-tree.test.ts`, and `tests/moves-dates.test.ts`: each rule with the move that is refused and the one beside it that works.
- `tests/moves-random.test.ts`: random views and moves. The view shows the row where it was put, nothing else moves except by the rules, and `undo` gives the values of the changed fields back.
- `tests/moves-command.test.ts` and `tests/mcp.test.ts`: the command with each kind of move and its wrong options, and the operation.

Sources: [Saved Views](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/datasets-and-views.md#saved-views).
