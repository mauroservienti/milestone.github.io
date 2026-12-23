---
layout: post
title: "Distance, coupling, volatility: when is coupling a problem?"
author: Mauro Servienti
synopsis: "Coupling isn't bad in itself: nothing works without it. It becomes a problem when components that share a lot of knowledge sit far apart and keep changing. Let's look at coupling through three dimensions, and at what they say about service boundaries."
header_image: /img/posts/distance-coupling-volatility/header.jpg
related:
- 2023-05-17-back-to-basics-boundaries.md
- 2026-12-16-finding-service-boundaries.md
- 2021-03-10-not-all-changes-are-born-equal.md
- 2024-02-16-events-magic.md
- 2022-01-25-lets-get-logical.md
- 2026-11-05-distributed-last.md
- 2026-11-09-back-to-basics-data-ownership.md
- 2022-03-12-where-we-are-going.md
- 2027-03-16-logical-services-physical-hosts.md
resources:
- "[Balanced Coupling](https://coupling.dev/), Vlad Khononov's site about the model in his book Balancing Coupling in Software Design"
- "[Connascence](https://en.wikipedia.org/wiki/Connascence) on Wikipedia"
tags:
- soa
- distributed-systems
- architecture
- logical-vs-physical
---

My notes are full of article ideas. Some are a paragraph long. A very old one was three words: "distance, coupling, volatility." No link, no context, and no memory of where it came from.

It turns out those three words are the dimensions of a model Vlad Khononov describes in [Balancing Coupling in Software Design](https://coupling.dev/). I had never heard of it, nor of connascence. Reading about it felt familiar, though. It gives names to things this blog has been saying for years.

> Khononov builds on [connascence](https://en.wikipedia.org/wiki/Connascence), introduced by Meilir Page-Jones in the nineties. Connascence classifies dependencies by strength, locality, and degree, and comes with a rule of thumb: the farther apart two elements are, the weaker their connascence should be.

In ["Back to Basics: service boundaries, autonomous components, and coupling"](https://milestone.topics.it/2023/05/17/back-to-basics-boundaries.html), I wrote that coupling isn't a problem in itself: it becomes one when the system keeps evolving. Then I moved on to autonomous components and never answered the obvious follow-up question. When exactly is coupling a problem?

## Is coupling bad?

No. A system with zero coupling is a set of components that don't work together. That's not a system; it's a collection.

Coupling is a measure, not a defect, and sometimes we want more of it. In ["Not all changes are born equal"](https://milestone.topics.it/2021/03/10/not-all-changes-are-born-equal.html), I used logging as an example. An application that depends on a logging interface, rather than on a specific logging library, is decoupled from the library. It still needs to be coupled to the logging interface, though: otherwise, it's not logging.

Components must share some knowledge to cooperate. The question is how much, between which components, and how often that knowledge changes. Those are the three dimensions.

## Three dimensions

### Integration strength: how much do they know about each other?

The more knowledge two components share, the more likely a change in one propagates to the other. Khononov names four levels, from the strongest to the weakest. Let's use hotels, as in the [Innsane](https://github.com/mauroservienti/innsane) demo, to make them concrete:

- **Intrusive:** Sales reads Registry's database tables directly. Any change to Registry's schema can break Sales.
- **Functional:** Sales and Registry both implement the rule that a closed hotel can't be booked. Change the rule, and both must change.
- **Model:** Sales and Registry share the same `Hotel` model. They don't implement each other's rules, but they agree on what a hotel looks like.
- **Contract:** Registry publishes a `HotelOnboarded` event carrying the hotel ID. Sales knows that the event exists and what's in it, nothing else.

A subtle variation of model coupling comes from our eagerness, as developers, to reuse code. Sales and Registry both have a hotel with a name and an address, so we introduce a `HotelBase` class and let both inherit from it. We end up with model hierarchies that work in version one, and only in version one. As soon as Sales needs something Registry doesn't, the base class either grows to fit both or gets in the way of both.

### Distance: how far apart are they?

Distance is the cost of a change that crosses components. Two methods in the same class are close: one commit changes both. Two namespaces are a bit farther apart. Two services are far, and two systems are farther still.

Distance isn't only about code. Two services owned by different teams are farther apart than two services owned by the same team, because changing both means coordinating people, not only commits.

Distance and knowledge also affect each other. The farther apart two components are, the harder it is to keep in mind why they're coupled. Two methods in the same class sit on the same screen, and the reason one depends on the other is right there. Two services in different repositories, owned by different teams, share knowledge that nobody sees in one place. The coupling stays, but the memory of why it exists fades. Distance doesn't only make a change expensive; it makes it surprising.

### Volatility: how often do they change?

A component that never changes can share all the knowledge it wants. Nothing propagates if nothing changes.

Volatility is mostly a business property. The core of the business, the part that sets it apart from competitors, changes all the time. Supporting parts and generic parts, the ones we could buy off the shelf, change much less.

## When is it balanced?

The model combines the three dimensions in a single expression:

```text
BALANCE = (STRENGTH XOR DISTANCE) OR NOT VOLATILITY
```

That might look cryptic; let's dissect it. Strength and distance should move in opposite directions:

- **Strong and close:** high cohesion. Things that share a lot of knowledge live together, and changing them is cheap.
- **Weak and far:** loose coupling. Things far apart share little, so changes rarely cross the distance.
- **Strong and far:** tight coupling. Every change crosses a long distance, and it's expensive every time.
- **Weak and close:** low cohesion. Unrelated things live together, and we pay for the proximity without getting anything back.

Then volatility steps in. If a component isn't expected to change, the imbalance doesn't hurt. A legacy system nobody touches can be as tightly coupled as it likes, at least as far as knowledge goes.

## Haven't we heard this before?

Yes, and that's what I like about it. Many rules this blog keeps repeating fit in one of those four boxes.

"What changes together stays together" is _strong and close_. Services sharing only IDs and a few events, as in ["Back to Basics: who owns the data?"](https://milestone.topics.it/2026/11/09/back-to-basics-data-ownership.html), is _weak and far_. A distributed monolith is _strong and far_: services that share models, databases, or business rules, deployed and owned separately.

The model also maps neatly onto logical and physical architecture, from ["Let's get logical!"](https://milestone.topics.it/2022/01/25/lets-get-logical.html). Logical boundaries decide integration strength: what each service knows about the others. Physical decisions decide distance: what's deployed where, and who owns it.

That's why distributing first is risky, as I argued in ["What I'm sure of is that it's distributed last"](https://milestone.topics.it/2026/11/05/distributed-last.html). Distribution increases distance. If the logical boundaries are still wrong, integration strength stays high, and we've just moved from _strong and close_ to _strong and far_. Same knowledge, more expensive changes.

The same goes for events. In ["Someone says event, and magically, coupling goes away"](https://milestone.topics.it/2024/02/16/events-magic.html), I wrote that events are often used as a hammer to dismantle coupling. An event carrying the whole `Order` is model coupling, whatever the transport. Messaging can increase distance; it doesn't lower strength by itself.

## Volatility explains the exceptions

Every architect has seen two systems sharing a database table and said "never do that." Then they've seen two systems sharing a table of countries and said nothing.

Volatility is the difference. The list of countries changes once in a blue moon. A shared orders table changes with every new business requirement. Same integration strength, same distance, very different pain.

It also tells us where to spend design effort. The core domain is the most volatile part of the system, so that's where balance matters most. A supporting component that barely changes can get away with shortcuts that would hurt in the core.

## What doesn't fit in the boxes?

The model accounts for runtime dependencies, too: a synchronous call makes two components behave as if they were closer, or more entangled, than their code suggests. In [ADSD](https://milestone.topics.it/2027/02/25/adsd-resources.html) terms, though, I find it useful to keep temporal coupling separate. Two services exchanging a small, stable contract over a synchronous call look balanced on paper: weak strength, long distance. When the called service is down, the caller is down too. The same goes for spatial coupling, which I wrote about in ["Where we're going, we don't need service discovery"](https://milestone.topics.it/2022/03/12/where-we-are-going.html).

Platform coupling is another. Say our application talks to a physical device through the .NET Framework library that ships with it. The library never changes, so by volatility alone the coupling is harmless. Then we want to move to modern .NET, and there's no modern .NET version of the library. The component that never changes gets to decide when we can change. Low volatility on one side doesn't help when the other side is the one that needs to move.

Knowledge is one way to be coupled. Time, location, and platform are others. Time and location hurt at runtime; platform hurts when we try to move. None of them shows up if we only look at what the code knows.

## Back to the hotel components

In ["Logical services, physical hosts"](https://milestone.topics.it/2027/03/16/logical-services-physical-hosts.html), a service's panel, its composition handlers, and its back end share a lot of knowledge: they're parts of the same service. Yet they're deployed far apart, into hosts other teams own.

By the formula, that's strong and far, which is exactly the tight-coupling box. The model also says how to make it acceptable. We can't shorten the distance without giving up the hosts, and we can't lower the strength without splitting the service. What's left is volatility: backward-compatible contracts between the pieces make each change look, from the other side, like no change at all. That's why I concluded that the contracts are the hard part, not the deploy button.

## Conclusion

Coupling isn't good or bad. It's a cost, and the three dimensions tell us when we pay it. Components that share a lot of knowledge should live close together. Components that live far apart should share little. And when something doesn't change, the rules relax.

None of this replaces [finding the right boundaries](https://milestone.topics.it/2026/12/16/finding-service-boundaries.html). It gives us words to explain why a boundary is wrong, which is half of the battle when convincing a team to move it.

---

Photo by <a href="https://unsplash.com/@diana_pole?utm_source=unsplash&amp;utm_medium=referral&amp;utm_content=creditCopyText">Diana Polekhina</a> on <a href="https://unsplash.com/photos/silver-and-black-necklace-on-yellow-textile-iUfusOthmgQ?utm_source=unsplash&amp;utm_medium=referral&amp;utm_content=creditCopyText">Unsplash</a>
