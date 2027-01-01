---
layout: post
title: "Why must a read model be a cache? Services writing to a shared read model"
author: Mauro Servienti
synopsis: "If services can write their own data into a shared search store, why can't they write their own fields into a shared read model? They can. The question is who owns the document they're writing to."
header_image: /img/posts/shared-read-model/header.jpg
tags:
- soa
- viewmodel-composition
- distributed-systems
related:
- 2019-03-26-read-models-a-knot-to-untie.md
- 2019-05-22-search-is-a-team-effort.md
- 2021-07-15-own-the-cache.md
- 2027-01-13-searching-paging-and-sorting.md
---

In May 2023, Alisher left a [comment](https://milestone.topics.it/2019/03/26/read-models-a-knot-to-untie.html#comment-6190465437) on ["Read models: a knot to untie"](https://milestone.topics.it/2019/03/26/read-models-a-knot-to-untie.html). In June, I replied, "Gimme a few days and I'll address it."

That was a long few days. 😅

The question is a good one, and it deserves more than a comment. In "Read models: a knot to untie," I argued that a read model built from data owned by many services is, in the end, a cache, and that nobody owns it. Then, in ["Search is a Team Effort"](https://milestone.topics.it/soa-search/2019/05/22/search-is-a-team-effort.html), every service writes its own data into a shared search store. So, why must a read model be a cache? Couldn't each service write its own fields into a shared document, the same way search does? For example, Pricing would update the price fields when prices change, without calling anyone else.

Alisher already accepted two downsides: some data must still be computed at read time, and the model is eventually consistent, so users can't always read their own writes. The remaining concern is that ownership blurs and clients, like a JavaScript front end, get coupled to fields owned by different services. Is that unavoidable?

Let's dissect that.

## Is it a cache or not?

Let's get the naming out of the way first. Any read model that holds data owned by someone else is a copy. The source of truth lives in the owning service; the read model is a projection of it, stored somewhere else for convenience or speed. A copy that can be thrown away and rebuilt is a cache, whatever we call it.

That's true for the search store too. In ["Searching, paging, and sorting in a distributed system: the complete picture"](https://milestone.topics.it/2027/01/13/searching-paging-and-sorting.html), I admitted it: the search database is a distributed cache, and every service writes to it.

So, yes, a shared read model is a cache. That's not the problem, though. Caches are fine. The problem, as I wrote in ["Own the cache!"](https://milestone.topics.it/2021/07/15/own-the-cache.html), is a cache nobody owns.

The real question is: who owns the shared read model?

## One document, many writers

Let's use the product page from the original article. Marketing owns name and description, Sales owns the price, and Warehouse owns availability. A shared read model could be a single document per product, like the following:

```json
{
   "id": 123,
   "name": "Espresso machine",
   "description": "Makes coffee. Good coffee.",
   "price": 249.99,
   "currency": "EUR",
   "inStock": true
}
```

Each service updates only its own fields. When Sales changes a price, it patches `price` and `currency` and leaves everything else alone. Nobody calls anybody. It looks neat.

Now, let's ask some uncomfortable questions.

**Who owns the document schema?** Not Marketing, Sales, or Warehouse: each owns a slice. If Sales wants to replace `price` with a list of price tiers, it needs to change a document that every other service also writes to. Someone has to agree on the new shape, and someone has to migrate the existing documents.

**Who creates the document?** If Sales sets a price before Marketing has created the product, is there a document to patch? Either Sales creates a half-empty document, or someone must go first. Now services depend on each other's order of operations.

**Who rebuilds it?** Say Warehouse had a bug and wrote wrong availability for a week. It wants to wipe its data and rebuild it. It can't drop the documents: they aren't Warehouse's. It has to patch every document, one field at a time, hoping nobody else is writing at the same moment.

**Who deals with concurrent writes?** Two services patching the same document at the same time need either partial updates the storage guarantees to be atomic, or optimistic concurrency and retries. Either way, a technical concern that belongs to nobody lands on everybody.

Each question has an answer. But each answer is a conversation between teams that, in a service-oriented architecture, aren't supposed to need one. That's the blurred ownership Alisher mentioned, and it's not a side effect. It's what a shared document is.

## How is search different, then?

Look closely at the search design, and you'll notice that services don't write into a shared document. Each one writes to its own tables. In the demo for the search article, each service has its own schema in the search database, and a database role that can write only to it. Ownership isn't a convention; the database enforces it.

Registry can wipe and rebuild `registry.hotels` without asking anyone. Sales can change the shape of `sales.nightly_rates` and its own search providers together, in one deployment. The only thing shared is the hotel ID and a small, technical contract: where providers plug in.

What about the other two questions? Nobody creates a shared row, because there isn't one. Each service inserts its own rows whenever it wants, in any order. If Sales writes rates for a hotel Registry hasn't published yet, nothing breaks: the search starts from Registry's hotels, so those rates sit unused until the hotel shows up. And since no two services ever write the same row, there are no concurrent writes to sort out.

> There's one more difference. The search store exists to find IDs: filtering, sorting, paging. Displaying the results is still ViewModel Composition's job. The search tables contain only what's needed to find things, nothing more, nothing less.

So, the fair comparison isn't "shared read model vs. search." It's "one document with many writers" vs. "one store with many owners." The storage is shared; the data isn't. That's the trick, and it's also the answer to the first half of Alisher's question: services can write to a shared store, as long as each of them writes to something it owns.

## What about the front end?

Let's go back to the JavaScript front end. It reads the product document and binds `name`, `price`, and `inStock` to the page. It's now coupled to fields owned by three different services, through a schema owned by none of them.

Is that unavoidable? Partially.

A page that shows data from three services is coupled to three services. There's no way around it: the page needs the data. ViewModel Composition doesn't remove that coupling either. What it does is make it explicit and give it an owner: the Sales handler decides what it adds to the view model.

That alone isn't freedom, though. If the front end binds `price` and Sales renames it, the page breaks, composed or not. In ["The Price of Freedom"](https://milestone.topics.it/2019/06/13/the-price-of-freedom.html), I called that approach Branding: a UI that defines the contract every service must respect. Sales can change how the price is displayed without asking anyone only if it also owns the UI fragment that displays it. That's full vertical ownership, and it comes with its own costs, like keeping the page visually coherent.

With a shared document, the front end is coupled to a storage schema instead. We've moved the composition problem from the request pipeline to the storage layer, and we lost the owner along the way. Changing how the price is displayed now means changing the Sales writer, the shared schema, and the front end, and hoping nothing else reads that field. Even a UI fragment owned by Sales wouldn't help much: the data it displays lives in a document Sales doesn't own.

So, coupling the UI to data from many services is unavoidable. How much each service can change on its own depends on how much of the vertical slice it owns, and a shape nobody owns caps it.

## And the data that can't be stored?

In "Read models: a knot to untie," I used shipping options as an example: they depend on who's asking and where they ship to. They can't be precomputed, unless we want to store every combination. The same goes for personalized prices, discounts for logged-in customers, or anything else that depends on the request.

Alisher acknowledged that some data must still be computed at read time. That means the page needs a read model and composition, or some other on-the-fly mechanism. We now have two ways to get data to the same page, with two sets of rules about freshness and ownership. If composition is needed anyway, the shared read model has to earn its place by being faster, or by enabling queries composition can't do.

## Reading our own writes

The last trade-off is the one Alisher already accepted: eventual consistency. A user changes a price and reloads the page, and the old price is still there, because the write to the read model hasn't happened yet.

It can be dealt with: the UI can show the value it just submitted, or poll until the read model catches up. But it's work, and it's work every service has to do for its own fields. With composition over each service's own storage, a service reads from the database it just wrote to, and the problem mostly goes away.

## So, when does it make sense?

A shared store is the right tool when we need to query across data owned by many services: search, filtering, sorting by something another service owns, then paging. Composition can't do that efficiently, and moving IDs from service to service is the naïve design from "Search is a Team Effort."

When it's needed, I'd apply the same rules as the search store:

- one store, many owners: each service writes to its own tables, documents, or collections, never to someone else's fields;
- only the data needed to query, nothing more;
- each service decides how fresh its data must be, and can wipe and rebuild it without asking anyone;
- displaying the results is a composition job.

For displaying a product page, though, I'd still compose.

## Conclusion

A read model doesn't have to be the runtime cache I described in 2019, but it's a copy of someone else's data, and that makes it a cache. Caches are fine, as long as someone owns them.

Services writing their own fields into a shared document share a schema, its migrations, its lifecycle, and its concurrency problems. Ownership blurs, not as an accident, but by design. Services writing to their own tables in a shared store share infrastructure, and that's a much cheaper thing to share.

Alisher, sorry for the delay. Better late than never ;-)

<!-- TODO: after publishing, reply in the Disqus thread on "Read models: a knot to untie" (comment 6190465437) with a link to this post. -->

---

<!-- TODO: header image and Unsplash credit -->
