## agent_output

Read bounded output/activity and legacy/structured artifact references for a known controlled Actor/Turn. Tree: list_agents; waiting: wait_agent. Never poll completion here.

```json
{
  "type": "object",
  "properties": {
    "target": {
      "type": "string",
      "description": "Canonical controlled path or direct-child name."
    },
    "turn_id": {
      "type": "string",
      "description": "Exact turn; default latest."
    }
  },
  "required": [
    "target"
  ]
}
```

## ask_user_question

Ask one flat question or 1–4 independent select questions via questions[] (overrides flat fields; each item requires options). kind=input: flat free text; select (default): options required (value defaults to label; multi_select returns array). Do not add "Other": custom input defaults true (false only for closed safety/protocol choices). Batch custom settings inherit flat settings. Defaults are never submitted automatically. Skip/timeout returns unanswered; only Stop interrupts.

```json
{
  "type": "object",
  "properties": {
    "question": {
      "type": "string"
    },
    "questions": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "question": {
            "type": "string"
          },
          "header": {
            "type": "string",
            "description": "Progress label, ≤12 chars."
          },
          "options": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "label": {
                  "type": "string"
                },
                "description": {
                  "type": "string"
                },
                "value": {
                  "type": "string"
                }
              },
              "required": [
                "label"
              ]
            }
          },
          "multi_select": {
            "type": "boolean"
          },
          "min_selections": {
            "type": "integer"
          },
          "max_selections": {
            "type": "integer"
          },
          "default": {
            "type": "string"
          },
          "allow_custom_input": {
            "type": "boolean"
          },
          "custom_input_label": {
            "type": "string"
          },
          "custom_input_prompt": {
            "type": "string"
          },
          "custom_input_default": {
            "type": "string"
          }
        },
        "required": [
          "question",
          "options"
        ]
      },
      "minItems": 1,
      "maxItems": 4
    },
    "kind": {
      "type": "string",
      "enum": [
        "select",
        "input"
      ]
    },
    "options": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "label": {
            "type": "string"
          },
          "description": {
            "type": "string"
          },
          "value": {
            "type": "string"
          }
        },
        "required": [
          "label"
        ]
      }
    },
    "multi_select": {
      "type": "boolean"
    },
    "min_selections": {
      "type": "integer"
    },
    "max_selections": {
      "type": "integer"
    },
    "allow_custom_input": {
      "type": "boolean"
    },
    "custom_input_label": {
      "type": "string",
      "description": "Custom-choice label; default \"Other...\"."
    },
    "custom_input_prompt": {
      "type": "string",
      "description": "Custom-choice prompt."
    },
    "custom_input_default": {
      "type": "string",
      "description": "Custom-choice initial text."
    },
    "default": {
      "type": "string"
    }
  }
}
```

## bash

Shell: tests/build/lint, packages, Git/processes, queries without dedicated tools, computed/template multi-file generation. Searches: grep/glob; known file content: write/edit, not shell redirection/wrappers. Long commands: run_in_background. Full output captured; only next-request capacity overflow yields recoverable artifact preview.

```json
{
  "type": "object",
  "properties": {
    "command": {
      "type": "string"
    },
    "description": {
      "type": "string",
      "description": "Short purpose."
    },
    "timeout": {
      "type": "number",
      "description": "Seconds."
    },
    "run_in_background": {
      "type": "boolean",
      "description": "Return output path immediately."
    },
    "monitor": {
      "type": "boolean",
      "description": "Run in background and deliver each stdout line as an event (even after turn ends). Emit only lines you need to react to; timeout stops it."
    }
  },
  "required": [
    "command"
  ]
}
```

## changed_diff

Read paged diffs for 1–64 explicit changed paths (incl. untracked; pass base_ref/target_ref for compare ranges). Prefer over raw git diff. offset and limit_per_path apply per path; follow continuation hints.

```json
{
  "type": "object",
  "properties": {
    "target_path": {
      "type": "string",
      "description": "Repo root hint."
    },
    "base_ref": {
      "type": "string",
      "description": "Compare base ref."
    },
    "target_ref": {
      "type": "string",
      "description": "Compare target ref (default HEAD)."
    },
    "paths": {
      "type": "array",
      "items": {
        "type": "string"
      },
      "minItems": 1,
      "maxItems": 64,
      "description": "Changed paths (1–64)."
    },
    "limit_per_path": {
      "type": "number",
      "description": "Max diff lines/path (default 200, max 800)."
    },
    "offset": {
      "type": "number",
      "description": "1-based diff line offset."
    },
    "context_lines": {
      "type": "number",
      "description": "Unified diff context lines."
    }
  },
  "required": [
    "paths"
  ]
}
```

## changed_diff_bundle

Read diff slices for multiple changed files in one call. Prefer this for large reviews before drilling down with changed_diff.

```json
{
  "type": "object",
  "properties": {
    "target_path": {
      "type": "string",
      "description": "Optional path inside the workspace to resolve the repository root from"
    },
    "base_ref": {
      "type": "string",
      "description": "Optional base git ref for compare-range review"
    },
    "target_ref": {
      "type": "string",
      "description": "Optional target git ref for compare-range review (defaults to HEAD when base_ref is provided)"
    },
    "paths": {
      "type": "array",
      "description": "Changed file paths to inspect in one bundle, relative to the workspace root or absolute inside it",
      "items": {
        "type": "string"
      },
      "maxItems": 64
    },
    "offset": {
      "type": "number",
      "description": "1-based diff line offset applied to each path in the bundle"
    },
    "limit_per_path": {
      "type": "number",
      "description": "Maximum diff lines to return per path in this bundle"
    },
    "context_lines": {
      "type": "number",
      "description": "Unified diff context lines to request"
    }
  },
  "required": [
    "paths"
  ]
}
```

## changed_scope

For change-set reviews, list worktree/range changes to set scope; keep explicit audit scope. After scope, fan out independent review lanes before reading every diff.

```json
{
  "type": "object",
  "properties": {
    "target_path": {
      "type": "string",
      "description": "Repo root hint."
    },
    "scope": {
      "type": "string",
      "enum": [
        "unstaged",
        "staged",
        "all",
        "compare"
      ],
      "description": "Default all."
    },
    "base_ref": {
      "type": "string",
      "description": "Base ref for compare (default HEAD~1)."
    },
    "refresh_overview": {
      "type": "boolean",
      "description": "Rebuild repo overview."
    },
    "offset": {
      "type": "integer",
      "minimum": 0,
      "description": "Pagination offset (default 0)."
    }
  }
}
```

## code_search

Literal path/content search, or extension provider search via provider_id. Prefer grep/glob for ordinary local lookup.

```json
{
  "type": "object",
  "properties": {
    "query": {
      "type": "string",
      "description": "String query to search for"
    },
    "path": {
      "type": "string",
      "description": "Optional file or directory scope for the search"
    },
    "limit": {
      "type": "number",
      "description": "Maximum number of matches to return"
    },
    "scan_offset": {
      "type": "number",
      "description": "Skip candidate files already scanned by a prior SOURCE_INCOMPLETE continuation."
    },
    "case_sensitive": {
      "type": "boolean",
      "description": "Whether the query should be matched case-sensitively"
    },
    "provider_id": {
      "type": "string",
      "description": "Optional extension capability provider id for provider-backed code search"
    }
  },
  "required": [
    "query"
  ]
}
```

## create_goal

Create only on explicit user/system/developer request, never infer from ordinary tasks. token_budget only if explicitly requested. Fails if a goal exists; update_goal changes status only.

```json
{
  "type": "object",
  "properties": {
    "objective": {
      "type": "string",
      "description": "Concrete target end-state across turns."
    },
    "token_budget": {
      "type": "number",
      "description": "Positive integer total budget; otherwise omit."
    }
  },
  "required": [
    "objective"
  ]
}
```

## edit

Read first so old_string matches current text. Applies edits sequentially and atomically (exact match, then normalized anchors; each old_string must be unique in the file unless replace_all). Later edits see earlier results. On failure inspect edit index, reread or use a smaller unique anchor — never full-file rewrite. Split oversized replacements.

```json
{
  "type": "object",
  "properties": {
    "path": {
      "type": "string"
    },
    "edits": {
      "type": "array",
      "minItems": 1,
      "items": {
        "type": "object",
        "properties": {
          "old_string": {
            "type": "string"
          },
          "new_string": {
            "type": "string"
          },
          "replace_all": {
            "type": "boolean",
            "description": "All occurrences; default false."
          }
        },
        "required": [
          "old_string",
          "new_string"
        ]
      }
    }
  },
  "required": [
    "path",
    "edits"
  ]
}
```

## exit_plan_mode

Parent-only interactive REPL approval of the finished plan. Approved → accept-edits; rejected → stay in plan and revise. Wait for Host approval before implementing.

```json
{
  "type": "object",
  "properties": {
    "plan": {
      "type": "string",
      "description": "Full plan, not summary: ≤40 lines, ≤3 bullet levels, one sentence/bullet. If larger, present the current phase for phase-by-phase approval."
    }
  },
  "required": [
    "plan"
  ]
}
```

## followup_task

Task/evidence for a direct child: idle starts a turn atomically; running receives it in-place without another slot.

```json
{
  "type": "object",
  "properties": {
    "target": {
      "type": "string",
      "description": "Canonical child path or direct-child name."
    },
    "objective": {
      "type": "string",
      "description": "Additional objective/evidence."
    },
    "quality_strategy": {
      "type": "object",
      "description": "Optional PatternTrace provenance; never admission control. Invalid/conflicting data ignored."
    }
  },
  "required": [
    "target",
    "objective"
  ]
}
```

## get_goal

Read current session goal: status, budget, used/remaining tokens and elapsed time.

```json
{
  "type": "object",
  "properties": {}
}
```

## glob

Find file paths by glob.

```json
{
  "type": "object",
  "properties": {
    "pattern": {
      "type": "string"
    },
    "path": {
      "type": "string",
      "description": "Search directory."
    }
  },
  "required": [
    "pattern"
  ]
}
```

## grep

Search file contents: regex by default, literal:true for verbatim/long text; glob tool for paths. Supports context, multiline, type and paging.

```json
{
  "type": "object",
  "properties": {
    "pattern": {
      "type": "string"
    },
    "literal": {
      "type": "boolean",
      "description": "Verbatim match; default false."
    },
    "path": {
      "type": "string",
      "description": "File/dir; default cwd."
    },
    "glob": {
      "type": "string",
      "description": "e.g. *.{ts,tsx}."
    },
    "type": {
      "type": "string",
      "description": "Language group (ts=ts/tsx/mts/cts); use glob for exact ext."
    },
    "output_mode": {
      "type": "string",
      "enum": [
        "content",
        "files_with_matches",
        "count"
      ],
      "description": "Default content."
    },
    "ignore_case": {
      "type": "boolean"
    },
    "-A": {
      "type": "number",
      "description": "Lines after (content)."
    },
    "-B": {
      "type": "number",
      "description": "Lines before (content)."
    },
    "context": {
      "type": "number",
      "description": "Lines around (content)."
    },
    "multiline": {
      "type": "boolean",
      "description": "Cross-line matches and dot; default false."
    },
    "head_limit": {
      "type": "number",
      "description": "Default 250; 0 uncaps count, not source bytes."
    },
    "offset": {
      "type": "number",
      "description": "Entries skipped; default 0."
    },
    "scan_offset": {
      "type": "number",
      "description": "Resume cursor after SOURCE_INCOMPLETE."
    }
  },
  "required": [
    "pattern"
  ]
}
```

## insert_after_anchor

Insert content after a unique anchor without rewriting the file; preferred for new sections in existing docs/configs.

```json
{
  "type": "object",
  "properties": {
    "path": {
      "type": "string"
    },
    "anchor": {
      "type": "string",
      "description": "Unique heading/marker."
    },
    "content": {
      "type": "string"
    }
  },
  "required": [
    "path",
    "anchor",
    "content"
  ]
}
```

## interrupt_agent

Interrupt a controlled child turn, preserving identity/history. Native/constructed supported; incapable external backends explicitly reject.

```json
{
  "type": "object",
  "properties": {
    "target": {
      "type": "string",
      "description": "Canonical controlled path or direct-child name."
    },
    "reason": {
      "type": "string",
      "description": "Attributable reason."
    },
    "scope": {
      "type": "string",
      "enum": [
        "turn",
        "subtree"
      ],
      "description": "Default turn; subtree interrupts all controlled active turns. Actors remain reusable."
    }
  },
  "required": [
    "target"
  ]
}
```

## kodax_manual

First source for using, installing, configuring, troubleshooting or extending KodaX itself, including its SDK. Other software is outside the manual. Answer from results, not other-product pretraining. KodaX uses ~/.kodax/config.json/KODAX_*, not .claude/settings.json/config.toml. Use an exact topic or free-text query. Omit both for the topic index. Explains where to check values, never reads secrets.

```json
{
  "type": "object",
  "properties": {
    "topic": {
      "type": "string",
      "description": "Exact topic ID; unknown returns index."
    },
    "query": {
      "type": "string",
      "description": "Free-text question (English/Chinese)."
    }
  },
  "required": []
}
```

## list_agents

Bounded caller-visible tree: capabilities, state, parent/active turn, result summary, recent activity and shared capacity.

```json
{
  "type": "object",
  "properties": {
    "path_prefix": {
      "type": "string",
      "description": "Canonical/caller-relative path prefix."
    },
    "state": {
      "type": "string",
      "enum": [
        "running",
        "idle",
        "closed"
      ]
    },
    "after_path": {
      "type": "string",
      "description": "Exclusive nextAfterPath cursor."
    },
    "limit": {
      "type": "number",
      "description": "1–50; default 20."
    }
  }
}
```

## list_dispatchable_agents

List host-allowed Native/Constructed/External executors; use returned canonical agent_id in spawn_agent.

```json
{
  "type": "object",
  "properties": {
    "required_skills": {
      "type": "array",
      "items": {
        "type": "string"
      },
      "description": "Every returned agent must declare all listed skills."
    },
    "required_capabilities": {
      "type": "object",
      "properties": {
        "streaming": {
          "type": "boolean"
        },
        "durableTasks": {
          "type": "boolean"
        },
        "inputRequired": {
          "type": "boolean"
        },
        "cancellation": {
          "type": "boolean"
        },
        "artifacts": {
          "type": "boolean"
        }
      },
      "description": "Required lifecycle capabilities."
    },
    "read_only": {
      "type": "boolean",
      "description": "true excludes external write/unknown remote effects."
    }
  }
}
```

## lsp_definition

Find the compiler-resolved definition at a file position, through imports, re-exports and overloads. Give 1-based line/character from a recent read. Prefer symbol_context for a named symbol's repo-wide callers/callees. Requires the language's server; returns install guidance if unavailable.

```json
{
  "type": "object",
  "properties": {
    "path": {
      "type": "string",
      "description": "File containing the symbol"
    },
    "line": {
      "type": "number",
      "description": "1-based line of the symbol"
    },
    "character": {
      "type": "number",
      "description": "Optional 1-based column of the symbol (defaults to the line start)"
    }
  },
  "required": [
    "path",
    "line"
  ]
}
```

## lsp_document_symbols

Outline a file's classes, functions, methods and fields with line numbers through its language server. Use to locate a member before navigation/editing without reading the file. For a module overview use module_context. Requires the matching language server.

```json
{
  "type": "object",
  "properties": {
    "path": {
      "type": "string",
      "description": "File to outline"
    }
  },
  "required": [
    "path"
  ]
}
```

## lsp_hover

Show the compiler-resolved type, signature and documentation at a 1-based file position, including resolved generics. Use before editing when you need types without reading the definition. Requires the matching language server.

```json
{
  "type": "object",
  "properties": {
    "path": {
      "type": "string",
      "description": "File containing the symbol"
    },
    "line": {
      "type": "number",
      "description": "1-based line of the symbol"
    },
    "character": {
      "type": "number",
      "description": "Optional 1-based column of the symbol"
    }
  },
  "required": [
    "path",
    "line"
  ]
}
```

## lsp_implementation

Jump from an interface, abstract method, or declaration site to implementation locations using the language server. Use this when definition only lands on a contract and you need the concrete implementers before changing behavior.

```json
{
  "type": "object",
  "properties": {
    "path": {
      "type": "string",
      "description": "File containing the symbol"
    },
    "line": {
      "type": "number",
      "description": "1-based line of the symbol"
    },
    "character": {
      "type": "number",
      "description": "Optional 1-based column of the symbol"
    }
  },
  "required": [
    "path",
    "line"
  ]
}
```

## lsp_incoming_calls

List language-server incoming callers for the callable at a file position. Use this for upstream/caller questions when you have the exact symbol location.

```json
{
  "type": "object",
  "properties": {
    "path": {
      "type": "string",
      "description": "File containing the callable symbol"
    },
    "line": {
      "type": "number",
      "description": "1-based line of the symbol"
    },
    "character": {
      "type": "number",
      "description": "Optional 1-based column of the symbol"
    }
  },
  "required": [
    "path",
    "line"
  ]
}
```

## lsp_outgoing_calls

List language-server outgoing callees from the callable at a file position. Use this for downstream/callee questions when you have the exact symbol location.

```json
{
  "type": "object",
  "properties": {
    "path": {
      "type": "string",
      "description": "File containing the callable symbol"
    },
    "line": {
      "type": "number",
      "description": "1-based line of the symbol"
    },
    "character": {
      "type": "number",
      "description": "Optional 1-based column of the symbol"
    }
  },
  "required": [
    "path",
    "line"
  ]
}
```

## lsp_prepare_call_hierarchy

Inspect call hierarchy root metadata for a symbol at a file position. Incoming and outgoing call tools prepare roots internally; a separate prepare call is unnecessary for those queries.

```json
{
  "type": "object",
  "properties": {
    "path": {
      "type": "string",
      "description": "File containing the callable symbol"
    },
    "line": {
      "type": "number",
      "description": "1-based line of the symbol"
    },
    "character": {
      "type": "number",
      "description": "Optional 1-based column of the symbol"
    }
  },
  "required": [
    "path",
    "line"
  ]
}
```

## lsp_references

List compiler-resolved references, including the declaration, at a 1-based file position before renaming or signature changes. Follows re-exports and aliases; excludes string/comment matches. Use impact_estimate for a quick name-only repo blast radius. Requires the matching language server.

```json
{
  "type": "object",
  "properties": {
    "path": {
      "type": "string",
      "description": "File containing the symbol"
    },
    "line": {
      "type": "number",
      "description": "1-based line of the symbol"
    },
    "character": {
      "type": "number",
      "description": "Optional 1-based column of the symbol"
    }
  },
  "required": [
    "path",
    "line"
  ]
}
```

## lsp_workspace_symbols

Search project-wide symbols by name through available language servers. Use this when you know a class/function/type name but not its file, and want compiler-indexed candidates before reading files or running broader text search. An empty query asks the server for its broad symbol list when supported.

```json
{
  "type": "object",
  "properties": {
    "query": {
      "type": "string",
      "description": "Symbol query text; may be empty for a broad server-supported listing"
    }
  }
}
```

## memory

Save, change or remove a durable memory note. operation write creates a note, edit changes one, delete removes one. id is a short lowercase slug naming the note. scope is project for facts about this repository, or user for preferences that apply everywhere. description is the one-line summary shown in the index, so make it specific enough to decide relevance without opening the note. body holds the details. why states the reason or incident behind the note. check says how to confirm the note is still true. userQuote is an exact quote from the current user message when the user asked for this change. Without userQuote, a write becomes a candidate that stays out of the index until confirmed. Without userQuote, edit and delete are refused.

```json
{
  "type": "object",
  "properties": {
    "operation": {
      "type": "string",
      "enum": [
        "write",
        "edit",
        "delete"
      ],
      "description": "Create, change or remove a note."
    },
    "id": {
      "type": "string",
      "description": "Short slug naming the note, e.g. test-command."
    },
    "scope": {
      "type": "string",
      "enum": [
        "project",
        "user"
      ],
      "description": "project (default) or user."
    },
    "type": {
      "type": "string",
      "enum": [
        "user",
        "feedback",
        "project",
        "reference",
        "procedure"
      ],
      "description": "Optional, and it only decides where the note sits in the index. Use user for who the user is, feedback for how the user wants you to work, project for a fact about this codebase, reference for where to find something outside it, and procedure for steps that worked."
    },
    "description": {
      "type": "string",
      "description": "One-line index summary."
    },
    "body": {
      "type": "string",
      "description": "The note details."
    },
    "why": {
      "type": "string",
      "description": "The reason or incident behind the note."
    },
    "check": {
      "type": "string",
      "description": "How to confirm the note is still true."
    },
    "userQuote": {
      "type": "string",
      "description": "Exact quote from the current user message authorizing this change."
    }
  },
  "required": [
    "operation",
    "id"
  ]
}
```

## memory_intent

Governed Memory: list accepted claims/refs; remember; correct/forget exact claim ref; decisions/show only when asked. Every mutation needs an exact affirmative current-user userQuote. remember/correct statement must be an exact claim span, never inferred/paraphrased, with claimKind; new claims require stable claimKey. approve/reject need exact decision ref plus authorization. Safe requests apply; ambiguity asks; conflicts become decisions; restricted content rejected.

```json
{
  "type": "object",
  "properties": {
    "operation": {
      "type": "string",
      "enum": [
        "list",
        "remember",
        "correct",
        "forget",
        "decisions",
        "show",
        "approve",
        "reject"
      ]
    },
    "statement": {
      "type": "string"
    },
    "targetRefId": {
      "type": "string",
      "description": "Exact list/recall claim ref, or exact decision ref."
    },
    "claimKind": {
      "type": "string",
      "enum": [
        "fact",
        "policy",
        "preference",
        "procedure"
      ]
    },
    "claimKey": {
      "type": "string",
      "description": "Stable identity, e.g. project.package_manager."
    },
    "userQuote": {
      "type": "string"
    },
    "reason": {
      "type": "string",
      "description": "User-supplied rejection reason."
    }
  },
  "required": [
    "operation"
  ]
}
```

## memory_recall

Read-only, current MemorySession-scoped prior experience for a concrete decision gap absent from current context; may return none. If prior experience is the known missing source, use before unrelated repo exploration. Current repo/environment facts require normal tools.

```json
{
  "type": "object",
  "properties": {
    "need": {
      "type": "string",
      "description": "Concrete prior-experience gap."
    }
  },
  "required": [
    "need"
  ]
}
```

## multi_edit

Apply multiple exact-text replacements to a single file in ONE atomic tool call.

## When to Use This Tool

- Several independent edits to the same file — especially when filling in a skeleton you just created with `write`.
- Bulk renames within one file (use `replace_all: true` per edit).
- Refactors that touch multiple spots in one file and should land all-or-nothing.

## When NOT to Use This Tool

- For a single change — call `edit` directly; the extra wrapping is unnecessary overhead.
- Without first calling `read` on the file in this conversation — your first failing `old_string` aborts the ENTIRE batch, so you pay for all the edits in tokens but land none of them.
- When later edits need to reference text an earlier edit overlaps — edits compose sequentially (each sees the result of the previous), so once `edits[k]` rewrites a region, text inside that region is no longer a valid anchor for `edits[k+1..]`. Either shrink the earlier edit to preserve the anchor, or merge them into one edit.

## Atomicity

The whole batch is atomic: if any single `old_string` fails to match, NO edits are written to disk and you get back an index pointing at the failing edit. Each `edits[i]` has the same semantics as one `edit` call — exact-match first, then safe-normalized anchor fallback; `replace_all: true` per edit for bulk renames.

## Uniqueness

Each `old_string` must be unique in the WHOLE current file, not just in the window you last read. A short snippet from a narrow `read` (single line, 6-line window, common phrase) is the #1 cause of "matched N places" errors. Widen the anchor with a nearby unique landmark (heading, function signature, distinctive comment, or a multi-line block), or set `replace_all: true` if every occurrence should change.

## Typical Pattern

(1) `write(path, skeleton_with_<!-- SECTION_A -->_placeholders)`; (2) `multi_edit(path, [{SECTION_A, realA}, {SECTION_B, realB}, ...])` — one batched call.

```json
{
  "type": "object",
  "properties": {
    "path": {
      "type": "string",
      "description": "The absolute path to the file"
    },
    "edits": {
      "type": "array",
      "description": "Sequence of edit operations to apply in order",
      "items": {
        "type": "object",
        "properties": {
          "old_string": {
            "type": "string",
            "description": "The text to replace (matched exactly, then via normalized fallback)"
          },
          "new_string": {
            "type": "string",
            "description": "The replacement text"
          },
          "replace_all": {
            "type": "boolean",
            "description": "When true, replace every occurrence of old_string (defaults to false)"
          }
        },
        "required": [
          "old_string",
          "new_string"
        ]
      }
    }
  },
  "required": [
    "path",
    "edits"
  ]
}
```

## read

Read line-numbered bounded text (offset/limit; partial lines require exact line_offset cursor). kodax-transient://text/ is local run-scoped storage: read directly. PNG/JPG/JPEG/GIF/WEBP return inline vision (don't reject as binary or re-read already visible images).

```json
{
  "type": "object",
  "properties": {
    "path": {
      "type": "string",
      "description": "Absolute path or supplied kodax-transient://text/ reference."
    },
    "offset": {
      "type": "number",
      "description": "Starting text line number."
    },
    "limit": {
      "type": "number",
      "description": "Text lines."
    },
    "line_offset": {
      "type": "number",
      "description": "0-based Unicode character offset within first line; use exact continuation cursor."
    }
  },
  "required": [
    "path"
  ]
}
```

## repo_overview

Workspace structure snapshot for repository work that needs structure. Reuse a supplied overview while applicable; a new session or task alone needs no call.

```json
{
  "type": "object",
  "properties": {
    "target_path": {
      "type": "string",
      "description": "Repo root hint."
    },
    "refresh": {
      "type": "boolean",
      "description": "Rebuild snapshot."
    }
  }
}
```

## send_message

Message, no new turn: running receives at next safe boundary; idle retains until next turn. Direct parent/child, admitted peer or broadcast capped at 20; Runtime validates forwarding lineage against cycles.

```json
{
  "type": "object",
  "properties": {
    "to": {
      "type": "string",
      "description": "Canonical path, child/peer name, parent, or *."
    },
    "content": {
      "type": "string"
    },
    "forwarded_message_id": {
      "type": "string",
      "description": "Received message ID when forwarding; omit otherwise."
    },
    "classification": {
      "type": "string",
      "enum": [
        "public",
        "internal",
        "sensitive"
      ],
      "description": "Default internal; cannot downgrade."
    }
  },
  "required": [
    "to",
    "content"
  ]
}
```

## skill

Load a listed Skill before other work when named or clearly matching the request (otherwise skip). Always load via skill, never read SKILL.md directly. Optional args forwards template input.

```json
{
  "type": "object",
  "properties": {
    "skill": {
      "type": "string",
      "description": "Skill name; leading slash accepted."
    },
    "args": {
      "type": "string"
    }
  },
  "required": [
    "skill"
  ]
}
```

## spawn_agent

Start a named direct child (returns canonical path; enforces shared concurrency/work budgets). For broad multi-file reviews, launch distinct read-only lanes once scope is known. Implementation lanes require read_only:false and a disjoint owned module or file set (incl. generated outputs); the child may diagnose its lane before patching. quality_strategy is optional telemetry, never admission control.

```json
{
  "type": "object",
  "properties": {
    "task_name": {
      "type": "string",
      "description": "Stable child name."
    },
    "objective": {
      "type": "string",
      "description": "Goal, constraints, evidence, output shape."
    },
    "read_only": {
      "type": "boolean",
      "description": "Default true (excludes file-write tools; read/verification tools stay within parent ceiling); false permits edits within parent ceiling."
    },
    "scope": {
      "type": "string",
      "description": "Scope hint."
    },
    "evidence_refs": {
      "type": "array",
      "items": {
        "type": "string"
      },
      "description": "file:/diff:/finding:/agent-turn:<path>#turn=<id> (legacy agent:<path>=latest; actor output must be terminal/visible)."
    },
    "constraints": {
      "type": "array",
      "items": {
        "type": "string"
      }
    },
    "model_hint": {
      "type": "string",
      "enum": [
        "fast",
        "balanced",
        "deep"
      ],
      "description": "balanced: ordinary work (default); fast: read-only mechanical lookup; deep: architecture/adversarial/synthesis. Unconfigured tiers inherit; write-capable fast stays on parent tier."
    },
    "agent_id": {
      "type": "string",
      "description": "Specialist canonical ID."
    },
    "provider": {
      "type": "string",
      "description": "Provider override; omitted inherits."
    },
    "model": {
      "type": "string",
      "description": "Model ID; omitted inherits."
    },
    "effort": {
      "type": "string",
      "description": "off/low/medium/high/xhigh/max; omitted/auto inherits. agent_id locks effort; conflicts rejected."
    },
    "isolation": {
      "type": "string",
      "enum": [
        "shared",
        "worktree"
      ],
      "description": "Default shared: edits are visible in the root workspace; do not reapply them. Worktree needs an explicit merge-back strategy."
    },
    "fork_turns": {
      "description": "Prior child turns replayed on follow-up: all (default), none, or N."
    },
    "quality_strategy": {
      "type": "object",
      "description": "{schemaVersion:1,stageId,pattern,role,laneRelation?,targetEvidenceRefs?}; Actor refs require exact agent-turn."
    }
  },
  "required": [
    "task_name",
    "objective"
  ]
}
```

## todo_create

Add one semantic milestone (returns generated {ok:true,id}; never supply an id; records plan, not execution). Plan multi-deliverable work, skip trivial/one-step tasks; inspect plan only when uncertain. Milestones are deliverables, not child Agents; several Agents may support one. Use the requested language, otherwise the request primary language, for subject/description/activeForm; keep source identifiers/paths/commands/quotes.

```json
{
  "type": "object",
  "properties": {
    "subject": {
      "type": "string",
      "description": "Imperative milestone title."
    },
    "status": {
      "type": "string",
      "enum": [
        "pending",
        "in_progress"
      ],
      "description": "Default pending; use in_progress if starting now."
    },
    "description": {
      "type": "string",
      "description": "Optional context; omit if title suffices."
    },
    "activeForm": {
      "type": "string",
      "description": "Supply for each milestone: present-continuous in_progress spinner label."
    },
    "evaluator": {
      "type": "string",
      "enum": [
        "build",
        "test",
        "lint"
      ],
      "description": "Optional completion check (npm run build/test/lint); use sparingly."
    },
    "metadata": {
      "type": "object",
      "description": "Optional opaque hook data."
    }
  },
  "required": [
    "subject"
  ]
}
```

## todo_get

Read one existing todo by stable id, including its subject, description, status, activeForm, note, evaluator, owner, and metadata. Read before resuming work when the compact row or current state is insufficient; runner-side handlers may have changed its status. If the desired patch is already clear, call todo_update directly. Returns {ok:true,item} or {ok:false,reason} for an inactive store or unknown id; todo_list provides canonical ids.

```json
{
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "description": "The todo id to retrieve (e.g. \"todo_3\"). Must match a current valid id."
    }
  },
  "required": [
    "id"
  ]
}
```

## todo_list

Read plan and canonical ids: omit id for summary list, pass id for full item details. Refresh only if state is unknown or changed externally. Inactive store returns {ok:false,reason}; stop todo calls.

```json
{
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "description": "Stable item ID; omitted lists plan."
    }
  }
}
```

## todo_update

Patch one todo by id (omitted fields survive). Mark in_progress with activeForm before work, completed only after finishing. Keep one in_progress item per owner. Use the requested language, otherwise the request primary language, for subject/description/activeForm/note; keep source identifiers/paths/commands/quotes. On evaluator/hook rejection, re-read and revise before retrying; skip no-op patches. Inactive store: stop todo calls.

```json
{
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "description": "Plan item ID."
    },
    "status": {
      "type": "string",
      "enum": [
        "in_progress",
        "completed",
        "failed",
        "skipped",
        "cancelled",
        "deleted"
      ],
      "description": "failed: retry; skipped: unneeded; cancelled: keep record; deleted: remove."
    },
    "note": {
      "type": "string",
      "description": "Reason/detail."
    },
    "activeForm": {
      "type": "string",
      "description": "Present-continuous spinner label (required for in_progress)."
    },
    "subject": {
      "type": "string",
      "description": "Imperative title."
    },
    "description": {
      "type": "string",
      "description": "Context; empty clears."
    },
    "evaluator": {
      "type": "string",
      "enum": [
        "build",
        "test",
        "lint"
      ],
      "description": "Runs npm run build/test/lint on completion."
    },
    "metadata": {
      "type": "object",
      "description": "Opaque shallow-merged data; null value deletes key, whole-field null clears."
    }
  },
  "required": [
    "id"
  ]
}
```

## tool_call

Call one active tool by name once its input contract is known from tool_search, tool_describe or a contract listed in this request. Target policy, permissions and result guardrails reapply.

```json
{
  "type": "object",
  "properties": {
    "name": {
      "type": "string",
      "description": "Active tool name."
    },
    "input": {
      "type": "object",
      "description": "Target JSON arguments."
    }
  },
  "required": [
    "name",
    "input"
  ]
}
```

## tool_describe

Return the full description and input schema for active tools. Compatibility entry; tool_search query="select:NAME[,NAME...]" also returns full contracts without a second lookup.

```json
{
  "type": "object",
  "properties": {
    "name": {
      "type": "string",
      "description": "Name of the active tool to describe."
    },
    "names": {
      "type": "array",
      "items": {
        "type": "string"
      },
      "description": "Optional list of active tool names to describe. Capped by the runtime."
    }
  }
}
```

## tool_search

Full active-tool contracts, for when no listed tool fits the need or a listed description is too short to call correctly. Listed tools are called directly; call other discovered tools through tool_call. Exact select:NAME[,NAME...] or keyword search over names/descriptions/parameters (+required and loose ranked terms). Keep using returned schema even if later menus compact.

```json
{
  "type": "object",
  "properties": {
    "query": {
      "type": "string",
      "description": "select:NAME[,NAME...] or +required loose keywords."
    },
    "max_results": {
      "type": "number",
      "description": "Default 5, max 15; ignored for select:."
    }
  },
  "required": [
    "query"
  ]
}
```

## undo

Revert the last file modification.

```json
{
  "type": "object",
  "properties": {}
}
```

## update_goal

Complete only with verified evidence for all requirements (disclose unverified scope). blocked requires external unblock and 3 consecutive turns with the same blocker_kind (rejected earlier). Never call just to stop work.

```json
{
  "type": "object",
  "properties": {
    "status": {
      "type": "string",
      "enum": [
        "complete",
        "blocked"
      ]
    },
    "blocker_kind": {
      "type": "string",
      "description": "Required blocked: stable obstacle ID compared across turns, e.g. awaiting-user-permission."
    }
  },
  "required": [
    "status"
  ]
}
```

## wait_agent

Yield for Agent mailbox evidence, user input, interruption, or timeout; wait sparingly when required Agent evidence is on the critical path (progress never wakes the model). Returns only a wake ack — read the following mailbox and reconcile the affected semantic milestone before waiting again.

```json
{
  "type": "object",
  "properties": {
    "timeout_ms": {
      "type": "number",
      "minimum": 10000,
      "maximum": 3600000,
      "description": "Milliseconds; default 120000. Longer waits cost no model call; user input wakes promptly."
    }
  }
}
```

## web_fetch

Read a URL as bounded plain text, or an extension resource via provider_id + capability_id.

```json
{
  "type": "object",
  "properties": {
    "url": {
      "type": "string",
      "description": "URL to fetch."
    },
    "provider_id": {
      "type": "string",
      "description": "Extension provider ID."
    },
    "capability_id": {
      "type": "string",
      "description": "Provider capability ID."
    }
  }
}
```

## web_search

Search the public web by query; cite sources. Use web_fetch when a URL is known.

```json
{
  "type": "object",
  "properties": {
    "query": {
      "type": "string",
      "description": "Search query to run"
    },
    "limit": {
      "type": "number",
      "description": "Maximum number of search results to return"
    }
  },
  "required": [
    "query"
  ]
}
```

## worktree_create

Create isolated Git worktree/branch for Agent work.

```json
{
  "type": "object",
  "properties": {
    "branch_name": {
      "type": "string",
      "description": "Explicit branch; optional."
    },
    "description": {
      "type": "string",
      "description": "Input used to generate a branch name."
    }
  }
}
```

## worktree_remove

Keep/remove a Git worktree directory and optionally its branch.

```json
{
  "type": "object",
  "properties": {
    "action": {
      "type": "string",
      "enum": [
        "keep",
        "remove"
      ]
    },
    "worktree_path": {
      "type": "string",
      "description": "Absolute worktree path."
    },
    "discard_changes": {
      "type": "boolean",
      "description": "true bypasses uncommitted/local-commit safety checks."
    }
  },
  "required": [
    "action",
    "worktree_path"
  ]
}
```

## write

Write UTF-8 new file or explicitly requested full rewrite (use edit for existing files). Avoid shell redirection/heredocs (bypasses diff/mutation tracking). For oversized files, write a skeleton then edit sections.

```json
{
  "type": "object",
  "properties": {
    "path": {
      "type": "string",
      "description": "Absolute file path."
    },
    "content": {
      "type": "string"
    }
  },
  "required": [
    "path",
    "content"
  ]
}
```
