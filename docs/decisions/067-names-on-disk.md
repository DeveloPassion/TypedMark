# Write notes under the name they have on disk

Status: implements #62, 2026-12-25. Extends the
[edits decision](040-edits-and-renames.md).

## Decision

Logical paths are compared after NFC normalization (`CM-550`), so the collection model
holds NFC paths. NTFS and most Linux file systems keep the form of a name, and there
`Café.md` with a combining accent (NFD) is another file than the NFC one. The writers used the
model path as a file name: a retype in place wrote a second file, and any edit beside
such a note stopped with `ENOENT`.

Plans and reports keep NFC paths. `src/names-on-disk.ts` turns a path into the name on
the disk, at the moment a writer reads, writes, or removes the file:

- A note that is edited in place keeps its name and its form. So does each folder.
- A new name is NFC. It goes into the folder that exists, also when that folder has an
  NFD name, so a move does not split a folder in two.
- The model reads neither links nor nested collections. When a name exists in several
  forms, such an entry counts only if nothing of the collection has the name. In the same
  way, a folder is not the file of a note, and a file is not a folder on the way to one.
- `edit`, `rename`, and `retype` take a path in each form, and on Windows with each
  separator.
- A target is taken when a file has it in either form, also a file that
  `exclude_paths` hides (`ER-14`). On a disk that ignores case, this includes a name in
  another case. The write looks again, so a file that takes the target after the plan stops
  it before anything changes.
- The journal of `update` and `add` has the names on the disk, so a failed or
  interrupted update puts the old files back under their own names.

When both forms of one note exist, one path stands for two notes. No link and no edit
can tell them apart, and a writer reads every note to keep its links. So `edit`,
`rename`, `retype`, `update`, and `add` stop with `ER-14` before they write, also when
the edit is about another note. The message names the path; rename or remove one of the
files first. `suggest-types --write` skips such a note. A folder that exists in both
forms is no problem while each path in it is one file. Other files in both forms stop a
plan only when they must move with a note folder.

Names in NFC or ASCII stay as they are. Each folder on the way to a file is listed once
per plan or write, not once per path. The resolver replaces the one that `update` and
`add` had for new files.

## Limits

- `rename` cannot change only the form of a name, because both forms are one path.
- A note that takes the path of a note that leaves in the same plan gets the form that
  this path had.
- When a folder exists in both forms, a new file goes into the NFC one.
- When the only folder with the name is a link or a nested collection, `edit`, `rename`,
  and `update` write into it, as they do for a name without another form.
- A name that mixes composed and decomposed letters is not found in another case.
- Validation does not report a note that exists in both forms.
- A finding of the validator on the content of a note has the name on the disk in its
  `path`. `retype` and `suggest-types` normalize it before they compare.

## Verification

`tests/nfd-note-names.test.ts` covers retypes, moves, renames, links inside such a note,
NFD folders, note folders, hidden and late targets, links, nested collections, `update`
with a failure and a recovery, `add`, and both forms together. The tests that need two
forms are skipped on a file system that treats them as one name, such as that of macOS.
No golden vectors: writer behavior is outside the vector contract, as in [decision
040](040-edits-and-renames.md).

Sources: [Collection Model](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/collection-model.md),
[Edits and Renames](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/edits-and-renames.md).
