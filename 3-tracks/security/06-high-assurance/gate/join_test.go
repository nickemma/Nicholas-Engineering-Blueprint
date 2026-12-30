package keys

import (
	"sync"
	"testing"
	"time"
)

// The hard one. Revoke is just about to tell the store. In this moment, a node joins, asks, and still gets a yes. The answer is slow.
func TestGateJoinInTheWorstMoment(t *testing.T) {
	bo, store := NameOf("bo"), NewStore("bo", "dee")
	c := NewCluster(store, time.Minute, time.Now)
	c.Join().Check("bo")
	store.mu.Lock() // nobody gets past here, so Revoke stops right before the store knows
	done := make(chan struct{})
	go func() { c.Revoke("bo"); close(done) }()
	time.Sleep(50 * time.Millisecond)
	joined := make(chan *Node, 1)
	go func() { joined <- c.Join() }()
	var late *Node
	var a asking
	yes := false
	select {
	case late = <-joined:
		a, yes = late.ask(bo), store.valid[bo]
	case <-time.After(300 * time.Millisecond): // Join waits for Revoke. That's fine, too
	}
	store.mu.Unlock()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("all nodes answer, and Revoke doesn't come back")
	}
	if late == nil {
		late = <-joined
	} else if yes {
		late.keep(a)
	}
	if late.Check("bo") {
		t.Fatal("this node joined while Revoke was on its way, and it still says yes to a dead key. When does Revoke look at who's there?")
	}
	if !late.Check("dee") {
		t.Fatal("a good key was refused")
	}
}

func TestGateManyJoinWhileAKeyDies(t *testing.T) {
	for range 200 {
		c := NewCluster(NewStore("bo", "dee"), time.Minute, time.Now)
		c.Join().Check("bo")
		var busy sync.WaitGroup
		var mu sync.Mutex
		var all []*Node
		for range 8 {
			busy.Go(func() {
				n := c.Join()
				n.Check("bo")
				mu.Lock()
				defer mu.Unlock()
				all = append(all, n)
			})
		}
		c.Revoke("bo")
		if c.Join().Check("bo") {
			t.Fatal("a node that joined after Revoke says yes to a dead key")
		}
		busy.Wait()
		for _, n := range all {
			if n.Check("bo") || !n.Check("dee") {
				t.Fatal("a dead key was accepted, or a good one refused")
			}
		}
	}
}

func TestGateNobodyWaitsForNothing(t *testing.T) {
	c := NewCluster(NewStore("bo"), 20*time.Second, time.Now)
	for range 5 {
		c.Join().Check("bo")
	}
	begin := time.Now()
	c.Revoke("bo")
	if took := time.Since(begin); took > 5*time.Second {
		t.Fatalf("all nodes answer, and Revoke took %v", took)
	}
}

func TestGateTwoKeysAtOnce(t *testing.T) {
	c := NewCluster(NewStore("bo", "dee", "cy"), time.Minute, time.Now)
	n := c.Join()
	for _, key := range []string{"bo", "dee", "cy"} {
		n.Check(key)
	}
	var busy sync.WaitGroup
	for _, key := range []string{"bo", "dee"} {
		busy.Go(func() { c.Revoke(key) })
	}
	busy.Wait()
	if n.Check("bo") || n.Check("dee") || !n.Check("cy") {
		t.Fatal("two revocations at once got into each other's way")
	}
}
