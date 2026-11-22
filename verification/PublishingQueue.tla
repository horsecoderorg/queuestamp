--------------------------- MODULE PublishingQueue ---------------------------
EXTENDS Integers, Sequences, FiniteSets

Drafts == {"post", "reply", "thread"}
Devices == {"chromeA", "chromeB"}
Copies == {"first", "requeued"}
Canonical == "first"
Nobody == "none"
Publisher == "publisher"
OtherPost == <<"other-account-post", 1>>
NoParent == <<"no-parent", 0>>
Total(d) == IF d = "thread" THEN 3 ELSE 1
Parent(d, n) == CASE d = "reply" -> OtherPost
                 [] n > 1 -> <<d, n - 1>>
                 [] OTHER -> NoParent
Expected(d, n) == [link |-> <<d, n>>, author |-> Publisher,
                   approvedText |-> <<d, n>>, parent |-> Parent(d, n)]

VARIABLE queue

Init == queue = [d \in Drafts |->
    [owner |-> Nobody, source |-> Nobody, phase |-> "ready", posts |-> <<>>, proof |-> <<>>, receipts |-> <<>>]]

Current(s) == Len(s.receipts) + 1
Complete(d, s) == Len(s.receipts) = Total(d)
ActiveRows(d) == IF Complete(d, queue[d]) THEN {} ELSE {Canonical}

Claim(d, device, copy) ==
    LET s == queue[d] IN
    /\ copy \in Copies
    /\ s.phase = "ready"
    /\ queue' = [queue EXCEPT ![d] = [s EXCEPT !.owner = device, !.source = Canonical, !.phase = "claimed"]]

Arm(d, device) ==
    LET s == queue[d] IN
    /\ s.owner = device /\ s.phase = "claimed" /\ ~Complete(d, s)
    /\ Len(s.posts) = Len(s.receipts)
    /\ queue' = [queue EXCEPT ![d].phase = "armed"]

Publish(d) ==
    LET s == queue[d] IN
    /\ s.phase = "armed"
    /\ queue' = [queue EXCEPT ![d] = [s EXCEPT
          !.posts = Append(@, Expected(d, Current(s))), !.phase = "awaitX"]]

BlockedBeforeClick(d) ==
    /\ queue[d].phase = "armed"
    /\ queue' = [queue EXCEPT ![d].phase = "claimed"]

LostXOutcome(d) ==
    LET s == queue[d] IN
    /\ s.phase = "armed"
    /\ \E posts \in {s.posts, Append(s.posts, Expected(d, Current(s)))}:
          queue' = [queue EXCEPT ![d] = [s EXCEPT !.posts = posts, !.phase = "awaitX"]]

Candidates(d, n) == LET p == Expected(d, n) IN
    {p, [p EXCEPT !.author = "someone-else"], [p EXCEPT !.approvedText = <<"different", n>>],
        [p EXCEPT !.parent = <<"wrong-parent", 1>>], [p EXCEPT !.link = <<"unrelated-link", n>>]}

Verify(d, evidence) ==
    LET s == queue[d] IN
    /\ s.phase = "awaitX" /\ Len(s.posts) = Current(s)
    /\ evidence = s.posts[Current(s)] /\ evidence = Expected(d, Current(s))
    /\ queue' = [queue EXCEPT ![d] = [s EXCEPT !.phase = "verified", !.proof = <<evidence>>]]

BeginSave(d) ==
    /\ queue[d].phase = "verified"
    /\ queue' = [queue EXCEPT ![d].phase = "saving"]

Save(d) ==
    LET s == queue[d] IN
    /\ s.phase = "saving"
    /\ queue' = [queue EXCEPT ![d] = [s EXCEPT
          !.receipts = Append(@, s.proof[1]), !.proof = <<>>,
          !.phase = IF Current(s) = Total(d) THEN "complete" ELSE "claimed"]]

LostSlackOutcome(d) ==
    LET s == queue[d] IN
    /\ s.phase = "saving"
    /\ \E receipts \in {s.receipts, Append(s.receipts, s.proof[1])}:
          queue' = [queue EXCEPT ![d] = [s EXCEPT !.receipts = receipts, !.phase = "awaitSlack"]]

ReconcileSlack(d) ==
    LET s == queue[d] IN
    /\ s.phase = "awaitSlack"
    /\ IF Len(s.posts) > Len(s.receipts)
          THEN queue' = [queue EXCEPT ![d].phase = "verified"]
          ELSE queue' = [queue EXCEPT ![d] = [s EXCEPT !.proof = <<>>,
                 !.phase = IF Complete(d, s) THEN "complete" ELSE "claimed"]]

ReturnUnpublished(d) ==
    LET s == queue[d] IN
    /\ s.phase \in {"claimed", "awaitX"}
    /\ Len(s.posts) = 0 /\ Len(s.receipts) = 0
    /\ queue' = [queue EXCEPT ![d] = [s EXCEPT !.owner = Nobody, !.source = Nobody, !.phase = "ready"]]

HappyNext == \E d \in Drafts:
    \/ \E device \in Devices: (\E copy \in Copies: Claim(d, device, copy)) \/ Arm(d, device)
    \/ Publish(d)
    \/ \E evidence \in Candidates(d, Current(queue[d])): Verify(d, evidence)
    \/ BeginSave(d) \/ Save(d)

Next == HappyNext \/ \E d \in Drafts:
    BlockedBeforeClick(d) \/ LostXOutcome(d) \/ LostSlackOutcome(d) \/ ReconcileSlack(d) \/ ReturnUnpublished(d)

Spec == Init /\ [][Next]_queue
ResponsiveSpec == Init /\ [][HappyNext]_queue /\ WF_queue(HappyNext)

AtMostOnePostPerSegment == \A d \in Drafts:
    LET s == queue[d] IN
    /\ Len(s.posts) <= Total(d)
    /\ Len(s.posts) = Cardinality({s.posts[n].link : n \in 1..Len(s.posts)})

VerifiedReceiptPrefix == \A d \in Drafts:
    LET s == queue[d] IN
    /\ Len(s.receipts) <= Len(s.posts)
    /\ \A n \in 1..Len(s.receipts): s.receipts[n] = s.posts[n] /\ s.receipts[n] = Expected(d, n)

ReceiptProofBeforeWrite == \A d \in Drafts:
    LET s == queue[d] IN
    IF s.phase \in {"verified", "saving", "awaitSlack"}
       THEN Len(s.posts) > 0 /\ s.proof = <<s.posts[Len(s.posts)]>>
            /\ s.proof[1] = Expected(d, Len(s.posts))
       ELSE s.proof = <<>>

OnlyOneUnrecordedSegment == \A d \in Drafts: Len(queue[d].posts) - Len(queue[d].receipts) <= 1

CorrectThreadParents == \A d \in Drafts: \A n \in 1..Len(queue[d].posts):
    queue[d].posts[n].parent = Parent(d, n)

NoEarlyCompletion == \A d \in Drafts: queue[d].phase = "complete" => Complete(d, queue[d])

CanonicalClaimAndQueue == \A d \in Drafts:
    /\ queue[d].owner \in Devices \cup {Nobody}
    /\ queue[d].source = (IF queue[d].owner = Nobody THEN Nobody ELSE Canonical)
    /\ Cardinality(ActiveRows(d)) = (IF Complete(d, queue[d]) THEN 0 ELSE 1)

AllComplete == \A d \in Drafts: queue[d].phase = "complete"
EventuallyComplete == <>AllComplete
=============================================================================
