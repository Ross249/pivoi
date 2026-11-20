--------------------------- MODULE CapturePipeline ---------------------------
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS MaxTime, MaxBuffer, MaxDomSkew
ASSUME MaxTime >= 2 /\ MaxBuffer >= 2 /\ MaxDomSkew >= 0

VARIABLES phase, clock, frames, pendingShifts, attributed, inflightJev,
          settled, dropped, targetAlive
vars == <<phase, clock, frames, pendingShifts, attributed, inflightJev, settled, dropped, targetAlive>>
terminal == phase \in {"DONE", "ABORTED"}
Ids == {frames[i].id : i \in 1..Len(frames)}
LastTs == IF Len(frames) = 0 THEN 0 ELSE frames[Len(frames)].ts
Distance(a, b) == IF a > b THEN a-b ELSE b-a
Frame(t, d) == [id |-> t+1, ts |-> t, domSnapshotId |-> d, acked |-> TRUE,
                staleDom |-> Distance(t,d) > MaxDomSkew]
Covered(s) == \E i \in 1..(Len(frames)-1) : frames[i].ts < s /\ s <= frames[i+1].ts
Candidates == (Ids \ settled) \ inflightJev

Init ==
    /\ phase = "INIT"
    /\ clock = 0
    /\ frames = <<>>
    /\ pendingShifts = {}
    /\ attributed = {}
    /\ inflightJev = {}
    /\ settled = {}
    /\ dropped = {}
    /\ targetAlive = TRUE

Tick ==
    /\ ~terminal
    /\ clock < MaxTime
    /\ clock' = clock + 1
    /\ UNCHANGED <<phase, frames, pendingShifts, attributed, inflightJev, settled, dropped, targetAlive>>

Begin ==
    /\ phase = "INIT"
    /\ phase' = "CAPTURING"
    /\ UNCHANGED <<clock, frames, pendingShifts, attributed, inflightJev, settled, dropped, targetAlive>>

FrameAccepted(t, d) ==
    /\ phase \in {"CAPTURING", "DRAINING"}
    /\ targetAlive
    /\ Len(frames) < MaxBuffer
    /\ IF Len(frames) = 0 THEN TRUE ELSE t > LastTs
    /\ frames' = Append(frames, Frame(t,d))
    /\ UNCHANGED <<phase, clock, pendingShifts, attributed, inflightJev, settled, dropped, targetAlive>>

Drop ==
    /\ phase \in {"CAPTURING", "DRAINING"}
    /\ Len(frames) = MaxBuffer
    /\ Len(frames) > 1
    /\ \E i \in 2..Len(frames) :
          /\ frames' = SubSeq(frames,1,i-1) \o SubSeq(frames,i+1,Len(frames))
          /\ dropped' = dropped \cup {frames[i].id}
    /\ UNCHANGED <<phase, clock, pendingShifts, attributed, inflightJev, settled, targetAlive>>

ObserveVisibleShift ==
    /\ phase = "CAPTURING"
    /\ targetAlive
    /\ Len(frames) > 0
    /\ \E s \in (frames[1].ts+1)..clock :
          /\ s \notin pendingShifts
          /\ pendingShifts' = pendingShifts \cup {s}
    /\ UNCHANGED <<phase, clock, frames, attributed, inflightJev, settled, dropped, targetAlive>>

Drain ==
    /\ phase = "CAPTURING"
    /\ Len(frames) > 0 \/ clock = MaxTime
    /\ phase' = "DRAINING"
    /\ UNCHANGED <<clock, frames, pendingShifts, attributed, inflightJev, settled, dropped, targetAlive>>

Score ==
    /\ phase = "DRAINING"
    /\ targetAlive
    /\ Len(frames) > 0
    /\ \A s \in pendingShifts : Covered(s)
    /\ attributed' = pendingShifts
    /\ pendingShifts' = {}
    /\ phase' = "SCORING"
    /\ UNCHANGED <<clock, frames, inflightJev, settled, dropped, targetAlive>>

Request ==
    /\ phase = "SCORING"
    /\ targetAlive
    /\ \E f \in Candidates : inflightJev' = inflightJev \cup {f}
    /\ UNCHANGED <<phase, clock, frames, pendingShifts, attributed, settled, dropped, targetAlive>>

Resolve ==
    /\ phase = "SCORING"
    /\ \E f \in inflightJev :
          /\ inflightJev' = inflightJev \ {f}
          /\ settled' = settled \cup {f}
    /\ UNCHANGED <<phase, clock, frames, pendingShifts, attributed, dropped, targetAlive>>

Disconnect ==
    /\ ~terminal
    /\ targetAlive
    /\ targetAlive' = FALSE
    /\ UNCHANGED <<phase, clock, frames, pendingShifts, attributed, inflightJev, settled, dropped>>

Complete ==
    /\ phase = "SCORING"
    /\ targetAlive
    /\ settled = Ids
    /\ inflightJev = {}
    /\ phase' = "DONE"
    /\ UNCHANGED <<clock, frames, pendingShifts, attributed, inflightJev, settled, dropped, targetAlive>>

Abort ==
    /\ ~terminal
    /\ ~targetAlive \/ clock = MaxTime
    /\ phase' = "ABORTED"
    /\ settled' = Ids
    /\ inflightJev' = {}
    /\ UNCHANGED <<clock, frames, pendingShifts, attributed, dropped, targetAlive>>

StayTerminal == terminal /\ UNCHANGED vars

Progress == Begin \/ Drain \/ Score \/ Request \/ Resolve \/ Complete \/ Abort
Next == Progress \/ Tick \/ Disconnect \/ Drop \/ ObserveVisibleShift
        \/ (\E t,d \in 0..clock : FrameAccepted(t,d))
        \/ StayTerminal
Spec == Init /\ [][Next]_vars /\ WF_vars(Tick) /\ WF_vars(Progress)

MonotonicFrameTimestamps ==
    \A i,j \in 1..Len(frames) : i < j => frames[i].ts < frames[j].ts
BoundedFrameDomSkew ==
    \A i \in 1..Len(frames) : frames[i].acked /\
        (Distance(frames[i].ts, frames[i].domSnapshotId) > MaxDomSkew => frames[i].staleDom)
NoOrphanShiftAttribution ==
    phase = "DONE" => pendingShifts = {} /\ (\A s \in attributed : Covered(s))
BoundedMemoryQueue == Len(frames) <= MaxBuffer
SingleTerminalOutcome == terminal => inflightJev = {}
EventualTermination == <>terminal
FairDraining == [] (phase = "DRAINING" => <> (terminal /\ Ids \subseteq settled))
=============================================================================
