# Another name for the metadata directory

Status: 2026-12-30. The planner that the [plugin decision](086-obsidian-plugin.md) asks for in its step 7. Extends the
[safe-writes decision](068-safe-writes.md), the [planner decision](088-planners-on-files.md), and the
[vault writer decision](089-vault-writer.md).

A hidden directory such as `.typedmark` is out of the way, and Obsidian Sync and Obsidian itself leave it out. A visible one
has neither property. A person who changes the name by hand has to do two things that belong together, and between them the
collection has no types.

## Decision

- **`planMetadataDirectory(reading, name)` in the engine makes the plan.** It uses no Node. `changeOf`, `applyEdit`, and `VaultWriter`
  take the plan as each other one, so it is all or nothing on a disk and in a vault. The command is `rename-metadata`, and the operation of the MCP server is `renameMetadata`.
- **The folder moves as one step.** A plan has a new part `folders`, and so does a `Change`. What is in the folder is never listed for the move, so files that the format does not know,
  links, empty folders, and a nested collection go along, byte for byte. With one step for each file, the old empty folders
  would stay in a vault, because its writer removes no folder of a person.
- **`folders` is not `recased`.** A folder in `recased` is one of notes: the plan lists each file in it and refuses one that would go along
  without a word. Here everything goes along, and that is the wish. Only the root of the collection has such a folder.
- **Both journals keep their form.** On a disk, the folder is an entry of `recased` in the journal. The way back of that list is a rename in the same
  parent folder, whatever the two names are. In a vault it is a step of the kind `move`, or two through a free name when only the case changes. So an older release that knows these
  journals puts the files back, and deletes nothing.
- **The folder goes first, and then the text of `typedmark.md`.** Only that one value changes: comments, the order of the keys, line ends, and the mark at the start stay. A new key goes to its place in the table of
  the format, below the description.
- **For the default, the key goes away.** A new collection does not write it either, and `CM-200` makes both the same. So hidden to visible and back gives the
  same bytes when the key was not there. A key with a comment stays with the value `.typedmark`, because a removal takes the comment lines above it too (`ER-4`), and a person wrote those.
- **No link is rewritten.** The model reads nothing in the metadata directory as a note or an asset, so no link there resolves, and `ER-11` forbids to rewrite such a link. A rename of a note leaves it alone too. Links between two files
  of the directory stay right. `notRewritten` names each note, governed file, canvas, and base with a link to the old place, and `typedmark.md` when
  `assets_directory` is below it.
- **The name must work on each system,** because the collection can go to another one. Refused are a name that Windows does not keep, a no-break space, which Obsidian changes, `.git`, `.obsidian`, `.trash`, and the folder of a
  write. A name is taken when the root has an entry with it, also in another case, in another Unicode form, as a link, or in an excluded folder.
- **The model must be the same after the change.** The plan reads a second model from the same files with the new name. A new finding stops the plan, such as an automation that moves
  notes to that place. A type whose folder has this name stops it too, because the type could file no note any more. A pattern in `exclude_paths` that matches the new name has no effect
  on the directory (`CM-30`), so it does not stop it.
- **The writers look again.** Under the lock, the folder has to be there, and the new name has to be free. On a disk, this is looked at once more
  directly before the rename, because some systems put a folder in the place of an empty one without a word.
- **The way back takes no other folder.** When somebody made a folder with the old name after the stop, the recovery on a disk names it and changes nothing until it is away. Without that,
  it would try to put one folder on the other one.

## Cost

- **`update` and `add` need the same name in the system** (`SCE-58`). A collection with another name than its system stops there. The way is the name of the system, the
  update, and the new name again.
- The plan reads the collection as each other plan, and makes a second model.
- Other programs that know the path, such as a script or the ignore file of a sync tool, are not in the plan.

## What was not chosen

- **To rewrite links into the directory.** It would be against `ER-11`, and only for this command.
- **To rewrite `assets_directory`.** It is a second value of a person, and nothing in this tool reads it. The plan names it.
- **To refuse a visible name that `exclude_paths` matches.** That is a good way to hide the types from other programs that read the pattern.

## Limits

- A key that had no comment and was written with the default value is gone after a way there and back. A key with a visible name can come back at another place, and without its quotes.
- When the frontmatter of `typedmark.md` mixes two kinds of line ends, each line gets the first kind. The editor of `edit` does that for each note.
- A path in the text of a note, or in code, is not in `notRewritten`. Neither is one that a program makes.
- A type whose first folder comes from a value can still give this name later. `create` and `edit` refuse that place then.
- A new name with only another case or only other Unicode letters: the case works on each disk, and the Unicode form is the same name, so it is refused.
- Two folders for one name, after somebody made the old one again, are for the person: nobody can know which files belong where.
- In a vault, the journal and its limits are those of [089](089-vault-writer.md). This was tried with the model of a vault and with a disk, and not in Obsidian.

## Verification

- `tests/metadata-directory.test.ts`: there and back with equal bytes, the same model, each refusal, and what is named. Both writers stop at each call, and fail at each call on a disk, and all is old or all is new after the recovery.
- `tests/planners-on-files.test.ts`: the plan through the browser bundle with files in memory is the one from the folder.
- `tests/mcp.test.ts` and `tests/mcp-plans.test.ts`: the operation gives what the command prints, and `apply` writes it.
