# DEEP_VS_QUICK_REFERENCE.md: a worked example of the deep-search quality check

> **Reference only. Do not submit this verdict.**
> This is Claude's example of [task 2](SUBMISSION_TASKS.md#2-deep-search-quality-better-or-only-longer-e3),
> written at the lead's request so teammates' verdicts can be compared against it. The
> *Deep search quality* row (5 points) is judged by a person, never a model (rule E3): the
> verdict that counts is the teammate's own. They may use a different question; that is fine.

The question the grader asks: **is the deep answer *better*, or only longer?** Better means
broader coverage, sources the quick answer missed, sub-questions a person would actually ask,
and no padding.

## The run

**Question:** "Should a small team building a RAG app use MongoDB Atlas Vector Search or a dedicated vector database, and what would make them switch later?"

Asked on the deployed app (`https://nivesh-lumina-gateway.fly.dev`), 2026-10-07: same user, two fresh threads.

| | Quick (`req_43a582f2-ff6`) | Deep (`req_e344a495-6e2`) |
|---|---|---|
| Words | 127 | 448 |
| Sources read / cited | 4 / 4 | 13 / 12 |
| First token / total | 1.7 s / 3.1 s | 4.7 s / 9.6 s |
| Cost | $0.008517 | $0.009267 |

### The plan (deep only, streamed before any retrieval)

Planner's reason: "Identified key factors for choosing between database options."

| # | Sub-question | Planner's reason |
|---|---|---|
| 1 | MongoDB Atlas Vector Search features and capabilities | Understanding its strengths helps evaluate suitability for RAG app. |
| 2 | Dedicated vector database options and their advantages | Comparing alternatives provides insight into potential benefits. |
| 3 | Cost comparison between MongoDB Atlas and dedicated vector databases | Financial implications influence decision-making for small teams. |
| 4 | Common reasons for switching from MongoDB Atlas to another database | Identifying triggers for change aids in long-term planning. |

### Quick answer

> A small team building a RAG app should consider using MongoDB Atlas Vector Search if they already use MongoDB, as it simplifies their architecture by keeping vectors alongside application data, eliminating the need for a separate vector database. This approach reduces latency, cost, and complexity associated with ETL pipelines, making it ideal for teams prioritizing operational simplicity and leveraging existing MongoDB skills [1][3][4].
> 
> They might switch to a dedicated vector database later if their needs evolve to require a hands-off, auto-scaling service with predictable performance, or if vector search becomes their primary use case rather than just one feature among many [1][2]. Additionally, if their usage volume exceeds tier limits or if integration requirements expand beyond what MongoDB Atlas supports, that could also prompt a switch [2].

Sources: [1] inferensys.com · [2] comparestacks.com · [3] ragexplainedbetter.com · [4] tooldirectory.ai

### Deep answer

> ## Answer
> A small team building a RAG app should consider using MongoDB Atlas Vector Search for its integrated capabilities and ease of use, especially if they are already utilizing MongoDB for other data needs. However, if their application scales significantly or requires advanced features like high throughput and metadata filtering, they may later switch to a dedicated vector database that specializes in these areas.
> 
> ## MongoDB Atlas Vector Search features and capabilities
> MongoDB Atlas Vector Search offers extended capabilities for querying contextual data, performance improvements, and a data-streaming integration, making it easier for developers to build generative AI applications. Its integration with MongoDB's operational data store allows for hybrid queries that combine vector similarity with document model features, metadata filtering, and aggregation pipelines, providing a unified platform for application development [1][8].
> 
> ## Dedicated vector database options and their advantages
> Dedicated vector databases have evolved to provide essential long-term memory for AI applications, enabling reasoning and multi-step tasks across vast data points. They offer optimized algorithms for similarity search, advanced features like metadata filtering, and the ability to handle high throughput and low latency, which are critical for applications that require real-time performance [2][4][5]. These databases are specifically designed for vector workloads, making them more efficient than general-purpose databases like MongoDB for such tasks [5].
> 
> ## Cost comparison between MongoDB Atlas and dedicated vector databases
> MongoDB Atlas Vector Search has a tiered pricing model starting at $8/month, with potential hidden costs as usage scales, particularly when moving to dedicated clusters [7][9]. In contrast, dedicated vector databases like Qdrant can start at around $0.014/hour for the smallest node, potentially offering more predictable costs for larger workloads [6][8]. As applications grow, the cost of MongoDB Atlas can increase significantly, leading some teams to find dedicated solutions more economical in the long run [12].
> 
> ## Common reasons for switching from MongoDB Atlas to another database
> Teams may switch from MongoDB Atlas to dedicated vector databases for several reasons, including the need for better performance at scale, advanced features not available in Atlas, and cost predictability as workloads grow. Additionally, concerns about data residency and compliance with local regulations may drive organizations to seek alternatives that better align with their operational needs [10][12]. The operational complexity and potential for increased costs associated with scaling on Atlas can also prompt a switch [11][13].
> 
> ## What is still unknown
> The sources do not provide specific case studies or detailed comparisons of performance metrics between MongoDB Atlas Vector Search and dedicated vector databases in real-world applications. Additionally, there is no consensus on the exact thresholds (e.g., vector count or query performance) that would definitively necessitate a switch from MongoDB Atlas to a dedicated vector database.

Sources, by the sub-question that found them:

- **Sub-question 1:** [1] investors.mongodb.com
- **Sub-question 2:** [2] zignuts.com · [3] zignuts.com · [4] flowygo.com · [5] designgurus.substack.com
- **Sub-question 3:** [6] agentset.ai · [7] frontdeskreview.com · [8] agentset.ai · [9] costbench.com
- **Sub-question 4:** [10] europeanproviders.eu · [11] layerbase.com · [12] maximaconsulting.com · [13] portersfiveforce.com

## Claude's example verdict (reference only)

> **Broader, but not clearly better.** Deep reads 13 sources against quick's
> 4 and covers things quick never touches: real starting prices (Atlas tiers
> from $8/month against Qdrant's hourly node price), data residency as a reason to move, and an
> honest "still unknown" that names a real gap (no thresholds for when to switch). That is
> genuinely more research.
>
> But it loses the question. The user asked about **a small team**, and the plan never asks what a
> small team needs. Sub-questions 1 and 2 are generic ("features and capabilities", "options and
> their advantages") and read like brochure copy; sub-question 4 is the only one aimed at the
> actual decision. Some sources are weak (a Porter's five forces page, a "European alternatives"
> list), and two pairs are near-duplicates: zignuts.com with and without `www.`, and the same
> agentset comparison in both directions. The quick answer is shorter but more decisive about
> *when* to switch (when vector search becomes the main workload, or usage outgrows the tier).
>
> Verdict: deep is better on coverage and sources, worse on focus. A person would have asked "what
> does a small team optimise for, and what does switching later cost?"

## What to compare in a teammate's verdict

1. **Better or longer:** do they judge coverage, sources and focus, not word count?
2. **The plan:** do they say whether the sub-questions are ones a person would ask, and name the
   weak or overlapping ones?
3. **Specifics:** do they point to concrete differences (a fact only deep found, a source only
   deep read, padding they would cut)?
4. **Honesty:** the verdict should match what the two answers actually say.

## Findings worth an issue

- **Near-duplicate sources:** the merge dedupes by exact URL, so the `www.` and bare-host
  copies of one page count twice. Normalising the host before deduping would fix it.
- **The planner ignores the question's framing** ("small team"), which is the planner-prompt task
  ([task 5](SUBMISSION_TASKS.md#5-improve-the-planner-optional)).
