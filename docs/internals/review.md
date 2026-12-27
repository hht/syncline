# Review

What a fresh read-only reviewer of a diff checks that no gate does, and how it reports. Brief the reviewer with this page, the diff, and the planned commits.

- **Lifetimes.** When a change lets a request, connection, or stream live longer or do more after it starts, check that every bound decided when it started still holds to its end: token expiry, users `verify` refuses later, quotas, the subscription.
- **Documentation reach.** For each behavior the diff changes, search `README.md`, `docs/`, and their Chinese translations for every sentence describing it, not only the documentation in the diff; each must stay true.
- **Lean.** The gate checks the proofs and the tests compare the code with the definitions; what is left to read is whether the rules in plain words are all the module owes, each theorem says what its words say, the random inputs reach every state the code can be in, and the parts the definition leaves out (platform, wiring) are right.
- **Report.** At most 15 findings in 1,500 words, each with `file:line` evidence and labelled blocking or not by the rule in [AGENTS.md](../../AGENTS.md#commits); end with the count of blocking findings.
