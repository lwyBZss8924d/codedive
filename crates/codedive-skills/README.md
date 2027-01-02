# Skills, prompt templates and web search

`codedive_skills::Catalog::discover(agent_dir, cwd, home)` takes absolute
paths supplied by the session owner. Use one catalog for the session and
for the `skills` command.

* Display `diagnostics` locally at startup. Invalid files and collisions
  include the path and reason. Discovery continues.
* Append `system_prompt()` to the system message. It describes visible
  skills and prompt commands without loading skill bodies into the request.
* Pass each user message through `expand(text)` once before sending it.
  A leading `/skill:review` becomes a skill block followed by any arguments.
  Inline references in template arguments prepend one block per name to
  the expanded prompt. Backtick runs of matching length delimit code,
  where skill references stay literal. An escaped tick in prose and an
  unmatched run stay literal. Inside a span even a backslash immediately
  before the matching run cannot prevent it from closing. Unknown names
  and unreadable or invalidated files leave the user's words in place.
* Print `listing(false)` for human diagnostics or `listing(true)` for JSON.
  Both include inactive entries, sorted by name and path.

## Resolution

Project `.codedive` and `.prime/agent` directories come first. Then scan
`.agents/skills` from the working directory up to the closest Git root
(inclusive), skipping the home copy. Finally scan the user agent directory
and the user's `.agents/skills`. Within a scope the first valid enabled copy
wins. Directory entries are sorted. A broken or disabled copy cannot claim
a name. The probe selects the user directory from `CODEDIVE_HOME`,
`PRIME_AGENT_CODING_AGENT_DIR`, or the first of `~/.codedive` and
`~/.prime/agent` that exists.

An agent directory holds `skills/**/SKILL.md`, optional loose `skills/*.md`
and top-level `prompts/*.md`. The ancestor scan accepts packages only.
Dot entries, `node_modules` and symbolic links encountered during the walk
are skipped. A valid package ends descent. The walk reads `.gitignore`,
`.ignore` and `.fdignore` with literal components, one `*` per component,
directory suffixes, leading slashes and negation. It does not implement
the complete Git glob language. Maximum depth is 64, files are limited to
1 MiB each and expanded turns to 8 MiB.

```markdown
---
name: review
description: "Review a change for regressions"
disable-model-invocation: false
---
Check the changed behavior against the tests.
```

The frontmatter reader supports plain, quoted and block scalars plus
one level of scalar metadata. Use JSON escapes in double quotes.
Unsupported YAML produces a file diagnostic. Skills need a description
and a body. Names default to the package directory or loose file stem.
Use up to 64 lowercase ASCII letters, digits and single internal hyphens.
A hidden skill (`disable-model-invocation: true`) is still callable manually.
In each agent directory, `settings.json` can disable individual resources,
for example `{"skills":["-skills/review"],"prompts":["-prompts/summary.md"]}`.
The rules are those of Prime Agent. `!` takes a pattern for the path or the
name of a file or a skill folder, such as `!draft-*`, `!skills/**`,
`!v[0-9]` or `!{old,draft}`. `+` and `-` name one file or skill folder by its
path, either from this directory or in full. `-` wins over `+`, and `+` wins
over `!`. A backslash counts as `/`. Refresh the catalog after changing
settings or adding files. Invocations reread and validate the body.

A prompt's filename supplies its command. In `prompts/summary.md`, for
example, `Summarize $1 for ${@:2}` accepts `/summary "two files" the team`.
Positional arguments, `$@`, `$ARGUMENTS` and `${@:N:L}` expand in one pass.
The `skill:` namespace is reserved.

## Host function

`search::websearch(https, provider, key, query)` returns the reply as one text
with up to five results, in the form of Prime Agent. Supply the selected
user key at call time. The HTTPS adapter must verify the host and certificate
before returning a stream. The probe implements `search::Https` with
`codedive_tls::Connector`, including its private CA and deadline support.

| Provider | Request | Header | Probe key source |
|---|---|---|---|
| Serper | POST `google.serper.dev/search` | `X-API-KEY` | `SERPER_API_KEY` |
| You.com Eco | GET `ydc-index.io/v1/eco_search` | `X-API-Key` | `YOU_API_KEY` |

The probe defaults to Serper. Set `PRIME_AGENT_WEBSEARCH_PROVIDER=eco` to
select You.com. Keys are never CLI arguments. Search refuses a query that
contains the key, sends no redirects, and discards provider error bodies
and a transport error that contains the key. Replies are limited to 4 MiB.

`search::Search::select` decides whether a session offers the function. It
follows the rules of Prime Agent for the built-in skill `websearch`. The
switch `enableBuiltinSkills`, the exclusions in `skills` and the setting
`bundledSkills.websearch` can each remove it. Without that setting it needs a
key. Pass the private settings to `Choice::user` first. Then `Choice::agent_dir`
reads those beside the skills of the user, and `Choice::project` those of the
project, which can only say no. `webSearchProvider` is `serper` or `eco`.
Paths in `skills` start at the folder of built-in skills, `skills` next to the
program, although Codedive has no such file: `-websearch`, `!web*`.

`Search::pin` names the service and whether it has a key. Bind waiting work to
it. `Search::run` returns the text for the model with at most 8,192
characters. A failure is text too.

## Build and exercise

```sh
bazel build //crates/codedive-skills:skill_policy
bazel test //crates/codedive-skills:skills_test
bazel run //crates/codedive-skills:skills_probe -- skills --cwd "$PWD" --json
bazel run //crates/codedive-skills:skills_probe -- turn --cwd "$PWD" '/skill:review'
```

The standalone probe emits request JSON on stdout and warnings on stderr.
It also accepts `websearch QUERY` for use with a configured HTTPS peer.
The shared CLI and session registry must wire these interfaces separately.

AnTT checks the total policy for admission, preservation of a free slot
after a broken file, precedence, disabled and shadowed diagnoses, and the
Python authorization predicate. Project packages supply Markdown only.
The crate never starts Python. Parsing, filesystem behavior, request bytes
and TLS are separate runtime checks. The hosted probe links the existing
OpenSSL target outside the policy proof.
