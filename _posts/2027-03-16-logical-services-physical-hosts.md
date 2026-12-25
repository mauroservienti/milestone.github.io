---
layout: post
title: "Logical services, physical hosts: composing a service's UI and handlers into someone else's application"
author: Mauro Servienti
synopsis: "A logical service owns more than its back end: its UI components and composition handlers run in applications other teams own. How does each piece get there, referenced at build time or loaded at runtime, and what does each choice cost?"
header_image: /img/posts/logical-services-physical-hosts/header.jpg
enable_mermaid: true
related:
- 2027-02-02-four-plus-one-views.md
- 2022-01-25-lets-get-logical.md
- 2019-04-18-the-fine-art-of-dismantling.md
- 2019-06-13-the-price-of-freedom.md
- 2021-04-20-on-viewmodel-composition-and-ui-composition.md
- 2027-01-13-searching-paging-and-sorting.md
- 2026-12-22-heyi.md
resources:
- "[Service boundaries in the UI](https://bloggingabout.net/2026/12/24/service-boundaries-in-the-ui/) by [Dennis van der Stelt](https://bloggingabout.net/): each service's UI components compiled into one website, with IT/Ops owning the composition gateway and Branding owning the shell"
tags:
- soa
- distributed-systems
- architecture
- logical-vs-physical
- viewmodel-composition
---

In ["How does the 4+1 architectural view model help shape distributed systems?"](https://milestone.topics.it/2027/02/02/four-plus-one-views.html), I wrote that how a service's user interface component gets into the application is a development view decision, and "a topic for another article." Famous last words.

The same question showed up years earlier, in the comments of ["Let's get logical!"](https://milestone.topics.it/2022/01/25/lets-get-logical.html). Mark Phillips comes from microservices, where one container image ships one web app and its database schema. With logical services, one service's components end up in several hosts. In a Kubernetes world, we can't drop new DLLs into a running host: every image hosting the component must be rebuilt and redeployed. How does continuous delivery work, then?

It's the same question, asked from two sides. The 4+1 article asked it about UI components. Mark asked it about back-end ones. Let's answer both, with one example.

## What are we building?

The 4+1 article used payments. This time, let's go back to hotels. [Innsane](https://github.com/mauroservienti/innsane), the demo behind ["Searching, paging, and sorting in a distributed system: the complete picture"](https://milestone.topics.it/2027/01/13/searching-paging-and-sorting.html), has four services:

- **Registry:** hotels, their location, stars, amenities, and description.
- **Sales:** nightly rates.
- **Reservations:** rooms and bookings.
- **Marketing:** ratings and reviews.

Until now, Innsane only had a search page. Now it also has a [back office](https://github.com/mauroservienti/innsane#the-back-office): the pages hotel managers use to add a hotel, look at it, and edit it.

The hotel page is a composed page. Each service contributes a panel showing the data it owns:

- Registry's panel edits the name, the city, the stars, the amenities, and the description.
- Sales' panel edits the nightly rates.
- Reservations' panel edits the rooms, and shows how many are booked.
- Marketing's panel shows the rating and the latest reviews. It's read-only: reviews come from guests, not from hotel managers.

The edit page has a single "Save" button. Each panel keeps track of its own changes, and saving sends only the parts that changed: a manager changing the rates sends Sales' part, and the description stays untouched.

> Hotels aren't necessarily "created" at once, though. As ["The fine art of dismantling"](https://milestone.topics.it/2019/04/18/the-fine-art-of-dismantling.html) puts it, nobody in the business says "I want to create a hotel." Registry onboards it, then Sales sets its rates, and Reservations configures its rooms, possibly days apart, and done by different people.

Innsane's create page takes a shortcut, and it's a useful one to look at. The manager fills in the Registry, Sales, and Reservations panels and presses one button. One request reaches the gateway, and each service's handler takes its part of the form and sends a command to its own back end. If any part is invalid, for example a negative rate, the whole request fails, and nothing is sent: Registry never hears about the hotel. The page generates the hotel ID, and uses it as the request's idempotency key, so retrying the request can't add the hotel twice.

Saving the edit page works the same way. One request carries a part for each panel that changed, and a service's handler does nothing if there's no part for it. If Sales rejects the new rates, Registry's new description isn't sent either.

That's not a distributed transaction. Each back end processes its command on its own, later. What's atomic is the decision to send the commands: either all of them go out, or none does.

The page sees it too: the gateway answers as soon as the commands are on their way, and the hotel shows up only once Registry has processed its command. Innsane's edit page retries for a few seconds; a task-based UI, showing the pending work, would be more honest, and it's a topic for another article.

## Two hosts, neither of them yours

Let's look at what Registry owns for those pages. It's more than its back end:

- **A UI component:** the panel, with its form.
- **A composition handler:** it loads the hotel's details from Registry's database, for the panel to show.
- **A decomposition handler:** it receives the form post, and sends a command to Registry's back end.

Sales and Reservations own the same three pieces. Marketing's panel is read-only, so it has no decomposition handler. None of these pieces runs in the service's own host, though:

<div class="mermaid">
flowchart LR
  subgraph BackOffice[Back office application]
    RUI[Registry panel]
    SUI[Sales panel]
    XUI[Reservations panel]
    MUI[Marketing panel]
  end
  subgraph Gateway[Composition gateway]
    RH[Registry handlers]
    SH[Sales handlers]
    XH[Reservations handlers]
    MH[Marketing handlers]
  end
  RUI --> RH
  SUI --> SH
  XUI --> XH
  MUI --> MH
  RH --> R[(Registry)]
  SH --> S[(Sales)]
  XH --> X[(Reservations)]
  MH --> M[(Marketing)]
</div>

The panels run in the back office application. The handlers run in the composition gateway. Both hosts belong to someone else, usually a team that owns the application, and they host code from every service.

> Innsane already worked this way for search, and the back office follows the same pattern. In the demo, the gateway references the handlers as projects, and the website references the panels as projects, because everything lives in one repository. In a real system, it wouldn't be that simple, and that's what the rest of this article is about.

The decomposition handlers are exactly the kind of HTTP endpoint that sends a message, and needs to do it atomically. That's what ["Should the HTTP endpoint do the work?"](https://milestone.topics.it/2026/12/22/heyi.html) is about. In Innsane, the gateway maps the composition handlers with a transactional session, so all the handlers taking part in the same request send their commands in the same session. Committing the session doesn't send the commands right away: it stores them in the gateway's outbox, in the gateway's own database, and dispatches them from there. Either they're all stored, or none is. That's what makes creating and saving all or nothing.

## How does the panel get into the back office?

There are three options, and each one couples Registry's releases to the back office's in a different way.

### A package the application references

Registry publishes its panel as a package, for example an npm package or a Razor class library. The back office references it, like any other dependency.

It's the simplest option, and the most coupled one. A new panel version reaches production only when the back office team bumps the reference, rebuilds, and redeploys. Registry can't ship on its own.

Packages also share the application's dependencies. If the back office moves to the next major version of its UI framework, every panel has to follow, at the same time.

That's what the Innsane back office does. Each service ships its panel as a Razor class library, containing a JavaScript module and its styles, and the website registers the panels it references. Even with a package, there's a contract between the page and the panels: each panel module exports a title, a function to render it on the create page, and one to render it on the edit page, which also tells the page what changed. The page knows nothing else about the panels it hosts.

### A micro frontend loaded at runtime

Registry deploys its panel somewhere it controls, and the back office loads it at runtime, for example with module federation or web components.

Registry ships whenever it wants: the next page load picks up the new version. That's the main selling point, and it's a real one.

The price is that the contract is checked only at runtime. It's the same kind of contract Innsane's panels have: the shell and the panel must agree on how the panel is mounted, which inputs it gets, like the hotel ID, and what it hands back, like the changes to save. The design system is shared at runtime too, so a panel built against a different version can look out of place, or break. With a package, the back office's build and tests run against the panel before it ships. Loaded at runtime, nothing does.

Years ago, in ["The Price of Freedom"](https://milestone.topics.it/2019/06/13/the-price-of-freedom.html), I split UI approaches into two families. With Branding, the application owns the page, and services only provide the data. With what I called Magic, each service owns its part of the page too. Micro frontends sit firmly on the Magic side.

Each side buys what the other gives away. Branding trades flexibility for control: the application decides how everything looks and behaves, and the page stays consistent, at the cost of coupling every service's UI changes to the application's releases. Micro frontends make the opposite trade: each service ships its part whenever it wants, and the application gives up control over consistency, and over a contract nobody checks until runtime.

Complex UIs add one more cost. Components rarely live in isolation on a page. Sometimes the page can coordinate them: Innsane's edit page owns the "Save" button, asks each panel what changed, sends a single request, and tells each panel when the save succeeded. The panels never talk to each other, only to the page, through the same contract that mounts them. Other times, components need each other. Think of the "the invoice address is the same as the shipping address" checkbox at checkout. The shipping address belongs to Shipping's component, the invoice address to Finance's. When the checkbox is ticked, Finance's component needs the shipping address, and every change the user makes to it afterward. The two components can't call each other, or they'd be coupled again. They need something in between: a client-side broker, running in the browser, through which components publish and subscribe to messages. It can be as simple as DOM custom events, but it's messaging all the same. A message can arrive before the component that should handle it is loaded, two messages can arrive in an unexpected order, and one component can ship a new message format while the other still expects the old one. All the rules of distributed systems now apply to the UI too.

Freedom doesn't come for free, and Magic is the most expensive kind. It's a choice to think through thoroughly, not a default.

### Server-side composition

The back office asks the server for the hotel page, and the server composes it from fragments rendered by each service's handlers. That's [ViewModel Composition](https://milestone.topics.it/series/view-model-composition.html), with HTML instead of JSON, or with JSON and a client that renders each service's part.

This moves the problem rather than solving it. The panel lives on the server now, in the composition gateway. That's the second host, and the second half of the question.

> ["On ViewModel Composition and UI Composition"](https://milestone.topics.it/2021/04/20/on-viewmodel-composition-and-ui-composition.html) goes deeper into the difference between composing data and composing UI.

## How do the handlers get into the gateway?

That's Mark's question. The gateway is a container image. Registry's handlers are compiled into it. A new handler version means a new gateway image.

### Packages, again

Registry publishes its handlers as a NuGet package. The gateway references it, at a specific version. When Registry releases, something bumps the reference in the gateway repository: a person, or a bot like Dependabot or Renovate. The pull request builds a new image, and the gateway's pipeline deploys it.

Who merges the bump? If services own their components end to end, the Magic way, the version number has to carry the answer, and that means following [SemVer](https://semver.org) strictly. It gives each team a way to signal how risky a release is. A patch or a minor version says the change is backward compatible: the bump can go to production with automated checks only, merging on its own once the build and the tests pass. A major version says something can break: the bump waits for a person, and for more thorough testing. Bots like Renovate can enforce exactly that rule, automerging some kinds of updates and not others.

It's not as bad as it sounds. With automated bumps, most of Registry's releases reach production in the time it takes the gateway pipeline to run. The gateway team steps in only for major versions, or when the build or the tests fail.

Dependencies flow the other way too. Registry's handlers don't compile against nothing: they reference ServiceComposer, and in a real-world system, usually an SDK the gateway team publishes, with the base classes, the helpers, and the conventions every handler must follow. The back office is no different. Innsane describes the panel contract in a comment at the top of the page's script, which is fine for a demo; a real back office would ship it as a package, with the types and helpers a panel builds against. The host's SDK is a package like any other, so SemVer applies to it as well. A minor version adds something services can adopt whenever they want. A major version is the expensive one: every service has to move to it before the host can drop the old one, so the host has to support both for a while. It's expand, then contract, again, at the scale of every team.

### Loading assemblies at startup

Another option is for the gateway to load handlers at startup from a folder, instead of compiling them in. Each service publishes its handlers as an artifact, for example an OCI image with only the assemblies, and the gateway's pods mount them, for example with init containers.

ServiceComposer scans assemblies at startup, so it works. It also means that the gateway's tests never run against the handlers that go to production. A Registry release can break the gateway at startup, and the gateway team finds out from the pager.

Which one would I pick? Packages plus automated bumps, and where deployments are heading makes the choice even easier. More and more of them are containers, and more and more of those are compiled ahead of time, to start faster and use less memory. Native AOT can't load assemblies at runtime, and reflection-based assembly scanning doesn't survive trimming. I expect assembly scanning to give way to static linking, with the wiring generated at build time. In that future, loading handlers from a folder isn't an option anymore: everything a host runs is compiled into it. ServiceComposer is already on that path: since version 6, it can [generate the components registration at compile time](https://github.com/ServiceComposer/ServiceComposer.AspNetCore/blob/main/docs/registering-components.md) instead of scanning assemblies, and full support for AOT and trimming is coming soon.

## Who presses the deploy button?

In both hosts, the real question isn't technical. Who decides when a new version of Registry's components reaches production: Registry, or the team that owns the host?

The answer I like is: Registry decides that a version is ready, by releasing it, and the host decides when to take it, by merging the bump. Neither team waits for the other, as long as one rule holds:

> Hosts upgrade at different times, so every new version must work with the old version of everything around it.

Registry's components run in at least three places: its back end, the gateway, and the back office. They never upgrade at the same moment. For a while, the new panel talks to the old handlers, or the new handlers read from a database schema the old back end is still using. The contracts between the pieces of the same service are what make that work:

- **The composition contract:** the view model the handlers produce, and the panel reads.
- **The form contract:** what the panel posts, and the decomposition handlers read.
- **The messages:** the commands the decomposition handlers send to the back end.
- **The database schema:** the composition handlers read Registry's database directly, as the Innsane search and back office do, so the schema is a contract too.

They're contracts between parts of the same service, owned by the same team. That makes them easier to change, not free to change. Expand first, then contract: add the new field, ship everything that writes and reads it, then remove the old one.

The create and edit pages add one more wrinkle. Their requests carry each service's part of the form, and the pages themselves belong to the back office. Registry can add a field to its part without asking anyone, but the shape of the request as a whole, one part per service, is a contract between the page and all the services.

## Does the repository layout matter?

A bit. With one repository per service, Registry's panel, handlers, and back end live together, and the hosts consume packages. That's what the development view in the 4+1 article suggested.

With a monorepo, the hosts can reference Registry's handlers and panel as projects, as Innsane does. Every change to them rebuilds the hosts, and the bump disappears. The coupling doesn't, though: a Registry change still deploys the gateway and the back office, and with them every other service's components. The monorepo makes that faster, not optional.


## Conclusion

A service owns more than its back end. Its UI components and its composition and decomposition handlers are its code, even if they run in hosts other teams own. Getting them there is a development view decision, and each option trades release independence for safety in a different way:

- Packages are the most coupled, and the easiest to test.
- Micro frontends and assemblies loaded at startup ship independently, and move the contract checks to runtime.
- Server-side composition moves the UI problem into the gateway, where it becomes a back-end packaging problem.

Whatever we choose, the deploy button isn't the hard part. Backward-compatible contracts between the pieces of the same service are. With those, Registry releases when it's ready, the hosts pick the release up when they're ready, and nobody waits.

The [Innsane back office](https://github.com/mauroservienti/innsane#the-back-office) puts all of this together: four services, their panels in the website, and their handlers in the gateway.

---

Photo by <a href="https://unsplash.com/@iamrohitchoudhari?utm_source=unsplash&amp;utm_medium=referral&amp;utm_content=creditCopyText">Rohit Choudhari</a> on <a href="https://unsplash.com/photos/a-large-pile-of-brown-cardboard-boxes-with-blue-tape-qO2ztAz5g7A?utm_source=unsplash&amp;utm_medium=referral&amp;utm_content=creditCopyText">Unsplash</a>
