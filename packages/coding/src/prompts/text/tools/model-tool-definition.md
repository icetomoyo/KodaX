<!-- @key model-tool.edit.description -->
Read first so old_string matches current text. Applies edits sequentially and atomically (exact match, then normalized anchors; each old_string must be unique in the file unless replace_all). Later edits see earlier results. On failure inspect edit index, reread or use a smaller unique anchor — never full-file rewrite. Split oversized replacements.

<!-- @key model-tool.changed_diff.description -->
Read paged diffs for 1–64 explicit changed paths (incl. untracked; pass base_ref/target_ref for compare ranges). Prefer over raw git diff. offset and limit_per_path apply per path; follow continuation hints.
