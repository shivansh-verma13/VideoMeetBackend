# Fictional meeting retrieval and follow-up prototype

Run `node experiments/meeting-agent/evaluate.cjs` from the repository root. No packages, APIs, credentials, UI, or persistent writer are needed.

- Baseline ranks by unique query-term coverage. Experimental ranker learns pairwise logistic weights over term coverage, a simple explicit decision/action marker, and phrase match. Fit uses three fictional meetings; evaluation searches the combined corpus of six disjoint held-out meetings.
- MRR 0.50 to 1.00; nDCG@3 0.631 to 1.00; Hit@1 0/6 to 6/6 on this intentionally small fixture. These fixtures favor explicit decision and action markers, so results are a plumbing check, not evidence that the model generalizes. Before product use, compare against BM25 and evaluate larger independently judged meetings with unmarked actions, negation, ambiguous speakers and paraphrases.
- Retrieval gives exact snippets and `{meetingId,segmentId}`. Follow-up drafting is deterministic and extractive, only for explicit Action lines. Duplicate checks are exact token-set matches, not semantic. No sources means abstain.
- Callers must supply an already owner-authorized transcript catalog. Follow-up proposals use `{proposalId,title,body,sources}`. An ID never constitutes approval: an authenticated, trusted approval store must supply an immutable owner-bound snapshot, and the writer must enforce owner + proposal ID idempotency. This feature module does not record approvals, expose HTTP routes, or send or save real data.
