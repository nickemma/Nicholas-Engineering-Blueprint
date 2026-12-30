"""An engine that remembers, with one mistake, named by BROKEN, or with none: does the check notice?"""
import os

from engine import Engine
from pages import Table

MISTAKE = os.environ["BROKEN"]


class Remembering(Engine):
    def __init__(self, *arguments, **options):
        super().__init__(*arguments, **options)
        self.known, self.clock, self.reused = {}, 0, 0

    def key(self, text, number):
        size = self.pool.size
        return tuple(text[number * size if MISTAKE == "key" else 0:(number + 1) * size]), number * (MISTAKE != "key")

    def admit(self):
        """One at a time, each with what's known about its beginning."""
        queue, self.waiting = self.waiting, []
        while queue and len(self.running) < self.most:
            request = queue[0]
            text, size = request.prompt + request.out, self.pool.size
            request.table = Table(self.pool)
            for number in range((len(text) - (MISTAKE != "whole")) // size):
                entry = self.known.get(self.key(text, number))
                if entry is None:
                    break
                self.clock += 1
                entry[1] = self.clock - 1000 * number
                self.pool.share(entry[0])
                request.table.pages.append(entry[0])
                request.table.length += size
            while sum(map(self.needs, self.running + [request])) > len(self.pool.free) and self.forget():
                pass
            self.waiting = [request]
            super().admit()
            if self.waiting:
                request.table.cut(0)
                break
            self.reused += request.table.length
            queue.pop(0)
        self.waiting = queue

    def evict(self, plan):
        if not self.forget():
            super().evict(plan)

    def give(self, request, token):
        text = request.prompt + request.out + [token]
        full = (len(text) if MISTAKE == "last" else request.table.length) // self.pool.size
        if token == self.last or len(request.out) + 1 == request.count:
            for number, page in enumerate(request.table.pages[:full]):
                if self.key(text, number) not in self.known:
                    self.pool.share(page)
                    self.clock += 1
                    self.known[self.key(text, number)] = [page, self.clock - 1000 * number]
        super().give(request, token)

    def forget(self):
        while self.known:
            oldest = min(self.known, key=lambda k: self.known[k][1])
            page, _ = self.known.pop(oldest)
            self.pool.give_back(page)
            if self.pool.users[page] == 0:
                return True
        return False

    def forget_all(self):
        while self.forget():
            pass
