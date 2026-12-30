---
layout: post
title: "The vendor system is down again: designing integrations for long outages"
author: Mauro Servienti
synopsis: "Retries handle hiccups. When a third-party system is offline for hours, retries flood the error queue, and recovering takes days. What are the options to keep long outages out of the error queue?"
header_image: /img/posts/vendor-system-down-again/header.jpg
related:
- 2023-06-27-reject-commands.md
- 2019-09-10-businesses-dont-fail-they-make-mistakes.md
- 2027-01-14-hikyaku.md
tags:
- messaging
- nservicebus
- distributed-systems
- architecture
---

Let's imagine that our custom-built system needs to integrate with another one. That second one is outside of our control: a vendor provides it. It offers standard features, such as accounting-related activities and tasks.

The vendor system is offline from time to time, for different reasons. For example, it's down for maintenance every once in a while. That would be no big deal if it weren't for the integration services we built, which start failing every time. The team decides to rewrite the integration using messages, assuming that messages will pile up in the integration endpoint input queue while the vendor system is down.

> _Disclaimer: This article relies heavily on the [Particular Service Platform](https://docs.particular.net/platform/) features and its [documentation](https://docs.particular.net). I work for [Particular Software](https://particular.net), the makers of NServiceBus._

The assumption is correct, but it only alleviates the problem. Message processing expects a steady flow of messages from senders and publishers to receivers and subscribers. It assumes hiccups can happen. If something is broken or unavailable for a significant amount of time, it's better to account for that in the system design.

I analyzed designing for failures in ["What if my command was rejected?"](https://milestone.topics.it/2023/06/27/reject-commands.html). This article looks at a specific scenario and at the options we have to address it.

## What's the problem?

The article above, and the ones linked there, introduce the concept of transient errors. A transient error is a malfunction that lasts for a limited time. The server we're trying to contact is too busy now, and it'll be available to handle requests in a few seconds or minutes.

The easiest way to deal with a transient error is a retry policy. We start handling the incoming message, and it fails. The endpoint waits a few seconds before trying again, and so on, for a few attempts. If all retry attempts go badly, the endpoint moves the failing message to an error queue.

### Flooding is never a good idea

A few failed messages in the error queue are a non-issue. A few thousand are a significant problem. Not only because they signal an outage, but because they must be retried too.

Retrying a large backlog of failed messages takes time and needs to be done with a grain of salt. First, after solving the root cause, we retry a few messages and check that everything proceeds as expected. Then we retry a bigger chunk and wait, longer, for the outcome. Finally, we retry what's left. It can take days.

## Is an offline system a transient error?

It depends on how long it's offline. A vendor system that's down for two minutes is a transient error, and retries deal with it. A vendor system that's down for six hours is an outage. The design should be explicit about which of the two it's handling.

["What if my command was rejected?"](https://milestone.topics.it/2023/06/27/reject-commands.html) introduces the idea that we don't want to be failure driven: we want to drive the failure. How does that apply to our integration scenario?

Being failure driven means relying on the recoverability policies to retry the failing integration attempts. NServiceBus comes with [immediate and delayed retries](https://docs.particular.net/nservicebus/recoverability/). If the vendor system is unavailable for longer than the total retry time, the endpoint moves the messages to the error queue. At that point, human intervention is mandatory: operations people investigate the issue and manually retry the failed messages once the vendor system is back.

Driving the failure means designing a system that heals itself. Can we make sure no integration message lands in the error queue because of a prolonged outage? Let's go through the options, from the one that requires the least design to the one that requires the most.

## Stretch the retries

The first option is to configure delayed retries to cover the expected outage. If the vendor's maintenance window lasts two hours, we can space retries so the last one happens after more than two hours.

There is a catch, and it's on purpose. The default recoverability policy stops scheduling delayed retries once 24 hours have passed since the previous one, and moves the message to the error queue. Retrying for days would hide the failure from operators, who might need to act to honor a service level agreement. A message that keeps failing is information, and someone should see it.

Stretching the retries also applies to every message the endpoint handles. A message failing because of a bug in our code gets the same long retries as one failing because the vendor is down. That's where a custom recoverability policy helps.

## A custom recoverability policy

We can introduce a [custom recoverability policy](https://docs.particular.net/nservicebus/recoverability/custom-recoverability-policy#implement-a-custom-policy) that treats integration failures differently from everything else:

```csharp
RecoverabilityAction IntegrationRetryPolicy(RecoverabilityConfig config, ErrorContext context)
{
    if (context.Exception is VendorUnavailableException)
    {
        // Every ten minutes, for up to six hours, then give up
        return context.DelayedDeliveriesPerformed < 36
            ? RecoverabilityAction.DelayedRetry(TimeSpan.FromMinutes(10))
            : RecoverabilityAction.MoveToError(config.Failed.ErrorQueue);
    }

    return DefaultRecoverabilityPolicy.Invoke(config, context);
}

var recoverability = endpointConfiguration.Recoverability();
recoverability.CustomPolicy(IntegrationRetryPolicy);
```

When the vendor is unavailable, the message is retried every ten minutes, for up to six hours. After that, it goes straight to the error queue: falling back to the default policy would first run another round of immediate retries against a vendor we already know is down. Any other failure follows the default policy.

The limit isn't optional. The 24-hour rule belongs to the default policy: a custom policy that returns `DelayedRetry` without checking `DelayedDeliveriesPerformed` retries forever, and operators never hear about it. If we take over recoverability, deciding when to give up is our job too.

A custom policy is a centralized solution. It reduces code duplication when many message handlers deal with the same vendor. However, the only thing it knows is the exception. It runs outside the incoming message context, and it can't easily tell which business case the failing message belongs to.

There is another problem. If the vendor is down and our endpoint receives a thousand messages, it tries each one of them, and each one of them fails. That's a thousand pointless calls to a system that we already know is down, every ten minutes.

## Stop trying so hard

What we'd like is for the endpoint to notice the outage and stop processing messages until the vendor is back. NServiceBus can't pause message processing.

> There is an open issue about it: [Particular/NServiceBus#6505](https://github.com/Particular/NServiceBus/issues/6505). If you believe it's a valuable feature, please add a comment.

However, NServiceBus has something very close: [automatic rate limiting](https://docs.particular.net/nservicebus/recoverability/#automatic-rate-limiting). It's a built-in [circuit breaker](https://en.wikipedia.org/wiki/Circuit_breaker). We configure it like the following:

```csharp
// notifier: whatever alerts the team, for example, email or chat
endpointConfiguration.Recoverability().OnConsecutiveFailures(10,
    new RateLimitSettings(
        timeToWaitBetweenThrottledAttempts: TimeSpan.FromMinutes(1),
        onRateLimitStarted: ct => notifier.VendorOutageStarted(ct),
        onRateLimitEnded: ct => notifier.VendorOutageEnded(ct)));
```

After ten consecutive failures, the endpoint switches to processing one message at a time. If that message fails, the endpoint waits one minute and tries the next one. As soon as a message succeeds, the endpoint switches back to regular processing. The two callbacks are a good place to tell someone that the vendor is down, and that it's back.

Instead of a thousand pointless calls, the endpoint makes one a minute. Messages pile up in the input queue, which was the original assumption, and stay out of the error queue.

> In an earlier version of this article, I suggested building a watchdog: something that monitors the vendor and stops the endpoint while the vendor is down. Rate limiting does the same job without the moving parts.

Rate limiting comes with a hard requirement, the same one pausing would have: it affects the entire endpoint. If the endpoint handles ten message types and only one talks to the vendor, a vendor outage slows down all ten.

That's a design decision, not a configuration one. Give the integration its own endpoint, handling only the messages that talk to the vendor. Then rate limiting slows down exactly what's affected and nothing else. It's also a good idea regardless: what changes together stays together, and the vendor integration changes when the vendor changes.

## Don't throw, defer

An unavailable vendor isn't exceptional: it happens every month. So far, though, we've been turning it into an exception and letting recoverability deal with it. What if the vendor client never throws, and returns the vendor's response instead?

For example, the vendor might respond with an HTTP 503 and a `Retry-After` header saying it's in maintenance until 6 PM. The client turns that into a result, and the handler decides what to do with it. There is no exception, so recoverability never kicks in:

```csharp
async Task Handle(ExportInvoice message, IMessageHandlerContext context)
{
    var result = await vendor.Export(message.InvoiceId, context.CancellationToken);

    if (result.VendorUnavailable)
    {
        var options = new SendOptions();
        options.DelayDeliveryWith(result.RetryAfter ?? TimeSpan.FromMinutes(10));
        options.RouteToThisEndpoint();
        await context.Send(message, options);

        metrics.ExportDeferred();
    }
}
```

When the vendor is unavailable, the handler sends the message back to the same endpoint, [delayed](https://docs.particular.net/samples/delayed-delivery/#defer-message-handling) by the time the vendor suggested, or ten minutes if it didn't. Exceptions stay for what's really unexpected, like a bug in our code or a response we can't parse, and those still go through recoverability.

There is a trade-off. Nothing fails, so automatic rate limiting doesn't see the outage either: it counts consecutive failures. If the vendor is down and a thousand messages arrive, each one calls the vendor and gets deferred, and does it again every time it comes back. That's the same thousand pointless calls every ten minutes we had with the custom policy.

The handler sees the message, so the delay can depend on what the message is about, too. However, from the endpoint's point of view, the message was handled successfully. Nothing failed, so nothing reaches operators. If the vendor is down for a week, the message bounces back and forth for a week, and nobody knows. That's precisely what the 24-hour rule on delayed retries is meant to prevent.

That's what the `metrics.ExportDeferred()` call in the handler is for. NServiceBus [emits OpenTelemetry traces and metrics](https://docs.particular.net/nservicebus/operations/opentelemetry), but as far as it's concerned, every deferred export is a success. A custom metric makes the deferrals visible:

```csharp
sealed class VendorExportMetrics
{
    readonly Counter<long> deferred;

    public VendorExportMetrics(IMeterFactory meterFactory)
    {
        var meter = meterFactory.Create("Accounting.VendorIntegration", "0.1.0");
        deferred = meter.CreateCounter<long>(
            "accounting.vendor.export.deferred",
            unit: "{export}",
            description: "Exports deferred because the vendor was unavailable");
    }

    public void ExportDeferred() => deferred.Add(1);
}
```

A handful of deferrals is a hiccup. Hundreds in half an hour is an outage, and an alert on the deferral rate tells operators about it, instead of a week of silence. The failure is no longer an error, but it's still information, and someone still sees it.

## Who's watching the vendor?

Rate limiting and deferring both discover the outage by calling the vendor. That's fine, but it's also late: someone should know the vendor is down before the first export bounces, and regardless of whether any export is waiting.

[Custom checks](https://docs.particular.net/monitoring/custom-checks/) are built for that. A custom check runs periodically in an endpoint and reports to ServiceControl, so the vendor status shows up in ServicePulse next to the rest of the system. The Particular docs have a [sample that monitors a third-party system](https://docs.particular.net/samples/servicecontrol/monitoring3rdparty/), which boils down to the following:

```csharp
class VendorMonitor(IVendorClient vendor)
    : CustomCheck("Accounting vendor", "Integrations", repeatAfter: TimeSpan.FromSeconds(30))
{
    public override async Task<CheckResult> PerformCheck(CancellationToken cancellationToken = default)
    {
        return await vendor.IsAvailable(cancellationToken)
            ? CheckResult.Pass
            : CheckResult.Failed("The accounting vendor is not responding.");
    }
}
```

A custom check doesn't, by itself, change how messages are processed. It gives operators visibility. The deferral metric tells them messages are waiting; the custom check tells them why. Deferring, the metric, and a custom check together are a reasonable combination.

As a bonus, ServiceControl publishes an event every time a custom check changes status, `CustomCheckFailed` and `CustomCheckSucceeded`. [Hikyaku](https://milestone.topics.it/2027/01/14/hikyaku.html) forwards those events to Zapier or any webhook, so "the accounting vendor is not responding" reaches people in their chat or on their phone, and "it's back" follows when it recovers. No one has to keep ServicePulse open to find out.

> Since ServiceControl version 7, publishing these events is disabled by default. To publish them, set [`EnableExternalIntegrationsPublishing`](https://docs.particular.net/servicecontrol/servicecontrol-instances/configuration#host-settings-servicecontrolenableexternalintegrationspublishing) to `true` on the ServiceControl Error instance.

People aren't the only possible subscribers, though. Nothing prevents the integration endpoint from [subscribing to the same ServiceControl events](https://docs.particular.net/servicecontrol/contracts) and knowing what the custom check knows:

```csharp
class VendorStatusHandler(VendorStatus vendorStatus) :
    IHandleMessages<CustomCheckFailed>,
    IHandleMessages<CustomCheckSucceeded>
{
    public Task Handle(CustomCheckFailed message, IMessageHandlerContext context)
    {
        if (message.CustomCheckId == "Accounting vendor")
        {
            vendorStatus.MarkDown(message.FailedAt);
        }
        return Task.CompletedTask;
    }

    public Task Handle(CustomCheckSucceeded message, IMessageHandlerContext context)
    {
        if (message.CustomCheckId == "Accounting vendor")
        {
            vendorStatus.MarkUp(message.SucceededAt);
        }
        return Task.CompletedTask;
    }
}
```

With that, the deferring handler can check `vendorStatus` first, and defer without calling the vendor while it's known to be down. The thousand pointless calls go away. The timestamps are there because ServiceControl can send the same events more than once, so an old event shouldn't override a newer status.

> If the custom check runs in the integration endpoint itself, it can share the status directly, no events needed. The events are useful when the check runs elsewhere, for example, in a dedicated monitoring endpoint, as in the Particular sample.

Treat it as a hint, not as the truth. The status lives in memory, ServiceControl publishes the events in batches, and if the integration endpoint is scaled out, only one of its instances receives each event. When in doubt, call the vendor: deferring, or rate limiting, still handles the failure.

## What if the business cares?

All the options so far treat every message the same way. They know the exception, or at most the message and the vendor's response. They don't know what the delay means for the business.

Let's say the messages export invoices to the accounting system. An invoice that reaches accounting two hours late is fine. An invoice that misses the month-end closing is not fine, and someone in finance needs to know. That's a business rule, and business rules over time are what sagas are for.

A saga can own the export of each invoice. A first attempt could look like this: the saga asks the integration endpoint to export the invoice; if the vendor is unavailable, the integration endpoint replies saying so, and the saga requests a timeout and tries again 30 minutes later. When the deadline gets close, it raises the alarm.

It works, but look at what happens during a long outage. A thousand invoices means a thousand saga instances, each one calling the vendor every 30 minutes. That's the thousand pointless calls again, with a saga in front.

What about the monitoring endpoint publishing a `VendorBackOnline` event, so all waiting sagas retry at once? It's tempting, but a saga instance is found by correlation, and an event with no invoice ID in it doesn't correlate to any of them. Something would have to keep track of every waiting invoice and send one message per invoice. That's a second buffer, and we already have one: the integration endpoint input queue.

Let's split the responsibilities instead. The integration endpoint owns retrying: its handler fails when the vendor is unavailable, and [rate limiting](#stop-trying-so-hard) turns a thousand waiting exports into one call a minute. When an export succeeds, rate limiting ends, and the queue drains by itself. That's the "vendor is back online" event, for free. The saga owns only the business decision:

```csharp
class InvoiceExportPolicy : Saga<InvoiceExportData>,
    IAmStartedByMessages<InvoiceIssued>,
    IHandleMessages<InvoiceExported>,
    IHandleTimeouts<ClosingDeadlineApproaching>
{
    protected override void ConfigureHowToFindSaga(SagaPropertyMapper<InvoiceExportData> mapper)
    {
        mapper.MapSaga(saga => saga.InvoiceId)
            .ToMessage<InvoiceIssued>(msg => msg.InvoiceId)
            .ToMessage<InvoiceExported>(msg => msg.InvoiceId);
    }

    public async Task Handle(InvoiceIssued message, IMessageHandlerContext context)
    {
        await context.Send(new ExportInvoice { InvoiceId = Data.InvoiceId });
        await RequestTimeout<ClosingDeadlineApproaching>(context, message.ClosingDeadline.AddHours(-4));
    }

    public Task Handle(InvoiceExported message, IMessageHandlerContext context)
    {
        MarkAsComplete();
        return Task.CompletedTask;
    }

    public Task Timeout(ClosingDeadlineApproaching state, IMessageHandlerContext context)
    {
        return context.Publish(new InvoiceExportAtRisk { InvoiceId = Data.InvoiceId });
    }
}
```

The saga sends the export once and sets a single timeout, four hours before the closing deadline. The integration endpoint replies with `InvoiceExported` when it succeeds, and the saga completes; the timeout then finds no saga and is ignored. If the timeout fires first, the saga publishes `InvoiceExportAtRisk`, and whoever subscribes, for example, a handler notifying finance, takes over the conversation with humans.

The vendor being down is a business situation, and the saga handles it as one. The saga doesn't care why the export is late. Even if an export ends up in the error queue after the integration endpoint gives up, the timeout still fires, and finance still hears about it.

> More on failures as business situations in ["Businesses don't fail, they make mistakes"](https://milestone.topics.it/2019/09/10/businesses-dont-fail-they-make-mistakes.html).

It's also the option that requires the most design. There is a saga, two more message types, and a business conversation about deadlines that someone has to have. It's worth it when the delay has business consequences, and overkill when it doesn't.

## Conclusion

An offline vendor system is a transient error for a few minutes and an outage for a few hours. Retries handle the former. For the latter, it's better to drive the failure than to let it flood the error queue.

The options, from the least to the most design:

- **Stretch the retries**, knowing the default policy gives up after 24 hours without a retry, on purpose.
- **A custom recoverability policy** that only knows the exception.
- **Automatic rate limiting**, in an endpoint dedicated to the integration.
- **Deferring in the handler**, which knows the message and the vendor's response, but hides the outage.
- **A custom check**, which doesn't fix anything but tells people what's going on.
- **A saga**, which knows the business case and decides what the delay means.

There is no silver bullet. Pick the least design that handles the outage you actually have. In many cases, rate limiting in a dedicated endpoint, plus a custom check, goes a long way. Add the saga on top of them when the business cares about the delay, not before.

---

Photo by <a href="https://unsplash.com/@glencarrie?utm_source=unsplash&amp;utm_medium=referral&amp;utm_content=creditCopyText">Glen Carrie</a> on <a href="https://unsplash.com/photos/a-black-and-white-photo-of-a-coffee-mug-V1Z65wFbQAo?utm_source=unsplash&amp;utm_medium=referral&amp;utm_content=creditCopyText">Unsplash</a>
