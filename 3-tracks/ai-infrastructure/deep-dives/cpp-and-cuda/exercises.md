# Exercise · Debug a C++ library

This page has one exercise, with no solution. It's optional practice: the deep dive is done when [the gate](gate/README.md) passes.

## Exercise 1: a tokenizer vocabulary that forgets words

You're given a small C++ library, a bug report, and a test suite that passes. The library is a tokenizer's vocabulary: token text to id and back, and an `encode` that splits text by greedy longest match, as simple subword tokenizers do. There's a bug in it, and both the tests and the sanitizer build missed it. Your job is the one you'll have with real code: reproduce it, find the cause with the tools from the lessons, prove it with a test, fix it, and explain it.

### The project

Make a new directory beside your lab, and copy the lab's `tools/` into it, so `./tools/lab` runs the same image:

~~~bash
mkdir -p ~/vocab-bug && cd ~/vocab-bug
cp -r ~/cxx-lab/tools .
~~~

Create `CMakeLists.txt`. `VOCAB_ASAN` turns on the sanitizers, as `LAB_ASAN` did in lesson 01:

<!-- file: CMakeLists.txt -->
~~~cmake
cmake_minimum_required(VERSION 3.28)
project(vocab LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

add_compile_options(-Wall -Wextra -Werror -g)
option(VOCAB_ASAN "Build with AddressSanitizer and UBSan" OFF)
if(VOCAB_ASAN)
  add_compile_options(-fsanitize=address,undefined -fno-omit-frame-pointer)
  add_link_options(-fsanitize=address,undefined)
endif()

add_library(vocab src/vocab.cpp)
target_include_directories(vocab PUBLIC include)

add_executable(tok app/tok.cpp)
target_link_libraries(tok PRIVATE vocab)

add_executable(vocab_test tests/vocab_test.cpp)
target_link_libraries(vocab_test PRIVATE vocab)

enable_testing()
add_test(NAME vocab COMMAND vocab_test)
~~~

The library, `include/vocab.hpp` and `src/vocab.cpp`:

<!-- file: include/vocab.hpp -->
~~~cpp
// A tokenizer's vocabulary: each token's text and its id. Ids are dense, in
// the order tokens were added. encode() splits text into tokens by greedy
// longest match, the way simple subword tokenizers do.
#pragma once

#include <cstddef>
#include <istream>
#include <string>
#include <string_view>
#include <unordered_map>
#include <vector>

class Vocab {
public:
    static constexpr int kUnknown = -1;

    // One token per line. The file's tokens get ids 0, 1, 2, ...
    static Vocab load(std::istream& in);

    // Adds a token, or finds it if it's already there, and returns its id.
    int add(std::string token);

    int id(std::string_view token) const;  // kUnknown if absent
    std::string_view text(int id) const;
    int size() const { return static_cast<int>(tokens_.size()); }

    // Greedy longest match from the left. A byte no token starts with
    // becomes kUnknown, and encoding carries on after it.
    std::vector<int> encode(std::string_view text) const;

private:
    std::vector<std::string> tokens_;                // id -> text
    std::unordered_map<std::string_view, int> ids_;  // text -> id; the keys point into tokens_
    std::size_t longest_ = 0;
};
~~~

<!-- file: src/vocab.cpp -->
~~~cpp
#include "vocab.hpp"

#include <algorithm>
#include <stdexcept>

Vocab Vocab::load(std::istream& in) {
    std::vector<std::string> lines;
    for (std::string line; std::getline(in, line);) {
        if (!line.empty()) {
            lines.push_back(std::move(line));
        }
    }
    Vocab v;
    v.tokens_.reserve(lines.size());  // one allocation for the whole file
    for (auto& line : lines) {
        v.add(std::move(line));
    }
    return v;
}

int Vocab::add(std::string token) {
    if (token.empty()) {
        throw std::invalid_argument("empty token");
    }
    if (auto it = ids_.find(token); it != ids_.end()) {
        return it->second;
    }
    const int id = size();
    tokens_.push_back(std::move(token));
    const std::string& stored = tokens_.back();
    ids_.emplace(std::string_view(stored), id);  // no copy: the key views the stored text
    longest_ = std::max(longest_, stored.size());
    return id;
}

int Vocab::id(std::string_view token) const {
    const auto it = ids_.find(token);
    return it == ids_.end() ? kUnknown : it->second;
}

std::string_view Vocab::text(int id) const {
    return tokens_.at(static_cast<std::size_t>(id));
}

std::vector<int> Vocab::encode(std::string_view text) const {
    std::vector<int> out;
    std::size_t i = 0;
    while (i < text.size()) {
        std::size_t len = std::min(longest_, text.size() - i);
        for (; len > 0; --len) {
            if (const int found = id(text.substr(i, len)); found != kUnknown) {
                out.push_back(found);
                break;
            }
        }
        if (len == 0) {
            out.push_back(kUnknown);
            len = 1;
        }
        i += len;
    }
    return out;
}
~~~

A command-line tool, `app/tok.cpp`:

<!-- file: app/tok.cpp -->
~~~cpp
// tok VOCAB [SPECIAL...]: load VOCAB, add each SPECIAL token, then encode each
// line of standard input. Prints each line's ids, and a count at the end.
#include <fstream>
#include <iostream>

#include "vocab.hpp"

int main(int argc, char** argv) {
    if (argc < 2) {
        std::cerr << "usage: tok VOCAB [SPECIAL...]\n";
        return 2;
    }
    std::ifstream file(argv[1]);
    if (!file) {
        std::cerr << "tok: can't read " << argv[1] << "\n";
        return 1;
    }
    Vocab vocab = Vocab::load(file);
    for (int a = 2; a < argc; ++a) {
        vocab.add(argv[a]);
    }
    int lines = 0, ids = 0, unknown = 0;
    for (std::string line; std::getline(std::cin, line); ++lines) {
        for (const int id : vocab.encode(line)) {
            std::cout << id << ' ';
            ++ids;
            unknown += id == Vocab::kUnknown;
        }
        std::cout << '\n';
    }
    std::cerr << "tok: " << vocab.size() << " tokens in the vocabulary; " << lines << " lines, "
              << ids << " ids, " << unknown << " unknown\n";
}
~~~

The tests, `tests/vocab_test.cpp`:

<!-- file: tests/vocab_test.cpp -->
~~~cpp
// The library's tests. They pass, in the normal build and under ASan.
#include <cassert>
#include <cstdio>
#include <sstream>
#include <vector>

#include "vocab.hpp"

int main() {
    std::istringstream file("the\n cat\n sat\nt\nh\ne\n");
    Vocab v = Vocab::load(file);
    assert(v.size() == 6);
    assert(v.id("the") == 0 && v.id(" sat") == 2 && v.id("dog") == Vocab::kUnknown);
    assert(v.text(1) == " cat");

    // Longest match first: "the" is one token, not t, h, e.
    assert((v.encode("the cat") == std::vector<int>{0, 1}));
    assert((v.encode("thet") == std::vector<int>{0, 3}));
    assert((v.encode("the dog") == std::vector<int>{0, Vocab::kUnknown, Vocab::kUnknown, Vocab::kUnknown, Vocab::kUnknown}));

    // Special tokens get the next ids; adding one twice returns the same id.
    assert(v.add("<bos>") == 6);
    assert(v.add("<eos>") == 7);
    assert(v.add("<bos>") == 6);
    assert(v.id("<eos>") == 7 && v.size() == 8);
    std::puts("vocab_test: all passed");
}
~~~

A small vocabulary, `vocab.txt`. Most tokens start with a space, because that's how a tokenizer stores the start of a word:

<!-- file: vocab.txt -->
~~~text
the
 cat
 sat
 on
 mat
 a
 t
h
e
c
s
o
n
m
.
 catastrophically
~~~

And the prompts from the report, `prompts.txt`:

<!-- file: prompts.txt -->
~~~text
the cat sat on the mat.
the cat sat on the mat.the cat sat on the mat.the cat sat on the mat.the cat sat on the mat.the cat sat on the mat.the cat sat on the mat.the cat sat on the mat.the cat sat on the mat.
the cat sat on the mat. catastrophically
~~~

### The bug report

"Since we added a `<bos>` token to the vocabulary, long prompts tokenize correctly at first, then turn into unknown ids, and every prompt after that one comes out unknown too. Long words like ` catastrophically` still work. The unit tests pass, and so does the ASan job in CI."

Build it both ways:

<!-- run: cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Release && cmake --build build && ctest --test-dir build --output-on-failure -->
<!-- run: cmake -S . -B build-asan -G Ninja -DCMAKE_BUILD_TYPE=Debug -DVOCAB_ASAN=ON && cmake --build build-asan && ctest --test-dir build-asan --output-on-failure -->

~~~bash
./tools/lab sh -c 'cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Release && cmake --build build'
./tools/lab sh -c 'cmake -S . -B build-asan -G Ninja -DCMAKE_BUILD_TYPE=Debug -DVOCAB_ASAN=ON && cmake --build build-asan'
~~~

Then the report's session:

<!-- run: ./build/tok vocab.txt < prompts.txt 2>&1 >/dev/null | grep -q ', 0 unknown$' -->
<!-- run: ! ./build/tok vocab.txt '<bos>' < prompts.txt 2>&1 >/dev/null | grep -q ', 0 unknown$' -->
<!-- run: ! ./build-asan/tok vocab.txt '<bos>' < prompts.txt > /dev/null 2> asan.txt && grep -q heap-use-after-free asan.txt -->

~~~text
$ ./tools/lab ctest --test-dir build-asan
Internal ctest changing into directory: /home/ada/vocab-bug/build-asan
Test project /home/ada/vocab-bug/build-asan
    Start 1: vocab
1/1 Test #1: vocab ............................   Passed    0.02 sec

100% tests passed, 0 tests failed out of 1

Total Test time (real) =   0.02 sec
$ ./tools/lab ./build/tok vocab.txt < prompts.txt > ids.txt
tok: 16 tokens in the vocabulary; 3 lines, 91 ids, 0 unknown
$ ./tools/lab ./build/tok vocab.txt '<bos>' < prompts.txt > ids-bos.txt
tok: 17 tokens in the vocabulary; 3 lines, 114 ids, 29 unknown
$ tail -n 1 ids.txt ids-bos.txt
==> ids.txt <==
0 1 2 3 6 7 8 4 14 15 

==> ids-bos.txt <==
-1 -1 -1 -1 -1 -1 -1 -1 10 -1 -1 -1 11 12 -1 -1 -1 -1 -1 13 -1 -1 14 15
~~~

Without `<bos>`, nothing is unknown. With it, the last prompt is almost all `-1`, apart from a few single characters and ` catastrophically`, id 15.

### What you hand in

- **A test that reproduces the report,** added to `tests/vocab_test.cpp`. It fails on the given library in both the Release and the ASan build. Under ASan, it fails with the sanitizer's report, not only an assertion.
- **The fix,** in `include/vocab.hpp` and `src/vocab.cpp`. Lookups stay right however many tokens are added, in any order, and `id()` still doesn't allocate: `encode` calls it for every candidate substring, so it's the hot path.
- **`POSTMORTEM.md`,** in your own words, with the evidence pasted in:
  - The ASan report from running `tok` with `<bos>` in the ASan build, and what each of its stacks tells you: the bad read, the free, and the allocation.
  - A gdb session on the Release build with a hardware watchpoint (`watch -l`) on the bytes of one short token's text, at the address the index reads it from. It stops at the instruction that overwrote them. Paste the backtrace, and say which code wrote there, and why it was allowed to.
  - The same watchpoint on a Debug build, and why it stops somewhere else.
  - Why the given tests passed, in the ASan build too.
  - Why adding `<bos>` set it off, and why loading the file never did.
  - Why the long prompt went wrong at its 65th token and not before. Work it out from the sizes of the objects involved.
  - Why ` catastrophically` kept working.
  - The fix you chose, one other fix you considered, and why you didn't choose it.

### Done when

1. With the fix, the report's session gives `0 unknown` with `<bos>`, and `diff ids.txt ids-bos.txt` prints nothing.
2. `ctest` passes in the Release and ASan builds. On a scratch copy with the original `src/vocab.cpp` and `include/vocab.hpp`, your new test fails in both.
3. A test adds 1000 more tokens one at a time, and after each one checks that every earlier token still has its id. It passes under ASan.
4. A test shows `id()` doesn't allocate. Count allocations by replacing the global `operator new` in the test program, and check that the count doesn't change across calls to `id()` with a short token, a long one, and one that isn't there.
5. Every point in `POSTMORTEM.md` is answered, and each claim is backed by output you pasted, not by a guess.

### Stretch goal

llama.cpp uses the same pattern. At tag b13331, the one lesson 04 built, `llm_tokenizer_plamo2::build` in `src/llama-vocab.cpp` fills a `std::unordered_map<std::string_view, llama_token>` whose keys view the vocabulary's own token texts. Explain why it's safe there. Then name a change to `llama_vocab` that would turn it into the bug you just fixed.

### Hints

Lesson 01 has the ASan build, and lesson 04 has gdb on a build with symbols and the pretty printers. Lesson 02 shows what a `std::vector` does to its elements when it grows, and where your moved-from bytes went in its first Break it. `sizeof(std::string)` and the `capacity()` of an empty `std::string` tell you how long a string can be before its text moves to the heap. For an `id()` that doesn't allocate, look up heterogeneous lookup in `std::unordered_map`: since C++20, `find` takes a `std::string_view` when the hash and the equality are both transparent.
