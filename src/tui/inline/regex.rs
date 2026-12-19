use super::characters::{is_punctuation_or_symbol, is_space, is_word};

type Spans = Vec<Option<(usize, usize)>>;

#[derive(Clone)]
enum Item {
    Range(char, char),
    Space,
    NotSpace,
    Word,
    Digit,
    PunctuationOrSymbol,
}

impl Item {
    fn matches(&self, character: char) -> bool {
        match self {
            Item::Range(first, last) => *first <= character && character <= *last,
            Item::Space => is_space(character),
            Item::NotSpace => !is_space(character),
            Item::Word => is_word(character),
            Item::Digit => character.is_ascii_digit(),
            Item::PunctuationOrSymbol => is_punctuation_or_symbol(character),
        }
    }
}

#[derive(Clone)]
struct Class {
    items: Vec<Item>,
    negated: bool,
}

impl Class {
    fn matches(&self, character: char) -> bool {
        self.items.iter().any(|item| item.matches(character)) != self.negated
    }
}

enum Node {
    Character(char),
    Class(Class),
    Start,
    End,
    WordBoundary,
    Sequence(Vec<Node>),
    Alternation(Vec<Node>),
    Group(Box<Node>, usize),
    Repeat {
        node: Box<Node>,
        min: usize,
        max: usize,
        lazy: bool,
    },
    Look {
        node: Box<Node>,
        ahead: bool,
        negated: bool,
    },
    Backreference(usize),
}

impl Node {
    fn anchored(&self) -> bool {
        match self {
            Node::Start => true,
            Node::Sequence(nodes) => nodes.first().is_some_and(Node::anchored),
            Node::Alternation(nodes) => nodes.iter().all(Node::anchored),
            Node::Group(node, _) => node.anchored(),
            _ => false,
        }
    }
}

pub struct Match {
    spans: Spans,
}

impl Match {
    pub fn start(&self) -> usize {
        self.spans[0].map_or(0, |(start, _)| start)
    }

    pub fn end(&self) -> usize {
        self.spans[0].map_or(0, |(_, end)| end)
    }

    pub fn range(&self, group: usize) -> Option<(usize, usize)> {
        self.spans.get(group).copied().flatten()
    }

    pub fn text<'input>(&self, input: &'input [char], group: usize) -> Option<&'input [char]> {
        self.range(group).map(|(start, end)| &input[start..end])
    }
}

enum Single {
    Character(char),
    Class(Class),
}

impl Single {
    fn accepts(&self, character: char) -> bool {
        match self {
            Single::Character(expected) => *expected == character,
            Single::Class(class) => class.matches(character),
        }
    }
}

enum Inst {
    One(Single),
    Many {
        single: Single,
        min: usize,
        max: usize,
        lazy: bool,
    },
    Start,
    End,
    WordBoundary,
    Split(usize, usize),
    Jump(usize),
    Save(usize),
    Mark(usize),
    Progress(usize),
    Look {
        body: Vec<Inst>,
        ahead: bool,
        negated: bool,
    },
    Backreference(usize),
    Match,
}

enum Frame {
    Branch(usize, usize),
    Restore(usize, usize),
    Many {
        pc: usize,
        low: usize,
        high: usize,
    },
    Lazy {
        inst: usize,
        at: usize,
        reach: usize,
    },
}

const NONE: usize = usize::MAX;

struct Compiler {
    base: usize,
    marks: usize,
}

impl Compiler {
    fn single(node: &Node) -> Option<Single> {
        match node {
            Node::Character(character) => Some(Single::Character(*character)),
            Node::Class(class) => Some(Single::Class(class.clone())),
            _ => None,
        }
    }

    fn body(&mut self, node: &Node, out: &mut Vec<Inst>) {
        match node {
            Node::Character(_) | Node::Class(_) => out.push(Inst::One(Self::single(node).unwrap())),
            Node::Start => out.push(Inst::Start),
            Node::End => out.push(Inst::End),
            Node::WordBoundary => out.push(Inst::WordBoundary),
            Node::Sequence(nodes) => nodes.iter().for_each(|node| self.body(node, out)),
            Node::Alternation(nodes) => {
                let mut jumps = Vec::new();
                for (index, alternative) in nodes.iter().enumerate() {
                    if index + 1 < nodes.len() {
                        let split = out.len();
                        out.push(Inst::Split(split + 1, 0));
                        self.body(alternative, out);
                        jumps.push(out.len());
                        out.push(Inst::Jump(0));
                        out[split] = Inst::Split(split + 1, out.len());
                    } else {
                        self.body(alternative, out);
                    }
                }
                for jump in jumps {
                    out[jump] = Inst::Jump(out.len());
                }
            }
            Node::Group(inner, index) => {
                out.push(Inst::Save(2 * index));
                self.body(inner, out);
                out.push(Inst::Save(2 * index + 1));
            }
            Node::Repeat {
                node,
                min,
                max,
                lazy,
            } => self.repeat(node, (*min, *max, *lazy), out),
            Node::Look {
                node,
                ahead,
                negated,
            } => {
                let mut body = Vec::new();
                self.body(node, &mut body);
                body.push(Inst::Match);
                out.push(Inst::Look {
                    body,
                    ahead: *ahead,
                    negated: *negated,
                });
            }
            Node::Backreference(index) => out.push(Inst::Backreference(*index)),
        }
    }

    fn repeat(&mut self, node: &Node, bounds: (usize, usize, bool), out: &mut Vec<Inst>) {
        let (min, max, lazy) = bounds;
        if let Some(single) = Self::single(node) {
            out.push(Inst::Many {
                single,
                min,
                max,
                lazy,
            });
            return;
        }
        for _ in 0..min {
            self.body(node, out);
        }
        let split = |here: usize, exit: usize| {
            if lazy {
                Inst::Split(exit, here + 1)
            } else {
                Inst::Split(here + 1, exit)
            }
        };
        if max == usize::MAX {
            let head = out.len();
            out.push(Inst::Split(0, 0));
            let mark = self.mark();
            out.push(Inst::Mark(mark));
            self.body(node, out);
            out.push(Inst::Progress(mark));
            out.push(Inst::Jump(head));
            out[head] = split(head, out.len());
            return;
        }
        let mut heads = Vec::new();
        for _ in min..max {
            heads.push(out.len());
            out.push(Inst::Split(0, 0));
            let mark = self.mark();
            out.push(Inst::Mark(mark));
            self.body(node, out);
            out.push(Inst::Progress(mark));
        }
        for head in heads {
            out[head] = split(head, out.len());
        }
    }

    fn mark(&mut self) -> usize {
        self.marks += 1;
        self.base + self.marks - 1
    }
}

pub struct Regex {
    program: Vec<Inst>,
    slots: usize,
    groups: usize,
    anchored: bool,
}

impl Regex {
    pub fn new(pattern: &str) -> Regex {
        let mut parser = Parser {
            pattern: pattern.chars().collect(),
            index: 0,
            groups: 0,
            names: Vec::new(),
        };
        let root = parser.alternation();
        assert!(parser.index == parser.pattern.len(), "unparsed regex tail");
        let anchored = root.anchored();
        let base = 2 * (parser.groups + 1);
        let mut compiler = Compiler { base, marks: 0 };
        let mut program = Vec::new();
        compiler.body(&root, &mut program);
        program.push(Inst::Match);
        Regex {
            program,
            slots: base + compiler.marks,
            groups: parser.groups,
            anchored,
        }
    }

    pub fn find_at(&self, input: &[char], from: usize) -> Option<Match> {
        let last = if self.anchored {
            from.min(input.len())
        } else {
            input.len()
        };
        let matcher = Matcher { input };
        let mut slots = vec![NONE; self.slots];
        let mut stack = Vec::new();
        for start in from..=last {
            if let Some(end) = matcher.exec(&self.program, start, &mut slots, &mut stack) {
                let mut spans: Spans = (0..=self.groups)
                    .map(|group| match (slots[2 * group], slots[2 * group + 1]) {
                        (NONE, _) | (_, NONE) => None,
                        (first, last) => Some((first, last)),
                    })
                    .collect();
                spans[0] = Some((start, end));
                return Some(Match { spans });
            }
        }
        None
    }
}

struct Matcher<'input> {
    input: &'input [char],
}

impl Matcher<'_> {
    fn exec(
        &self,
        program: &[Inst],
        start: usize,
        slots: &mut [usize],
        stack: &mut Vec<Frame>,
    ) -> Option<usize> {
        let base = stack.len();
        let (mut pc, mut position) = (0, start);
        loop {
            let mut ok = true;
            match &program[pc] {
                Inst::Match => return Some(position),
                Inst::One(single) => {
                    if self.input.get(position).is_some_and(|&c| single.accepts(c)) {
                        pc += 1;
                        position += 1;
                    } else {
                        ok = false;
                    }
                }
                Inst::Many {
                    single,
                    min,
                    max,
                    lazy,
                } => {
                    let reach = self.input.len().min(position.saturating_add(*max));
                    if *lazy {
                        let low = position.saturating_add(*min);
                        if low > reach
                            || !self.input[position..low].iter().all(|&c| single.accepts(c))
                        {
                            ok = false;
                        } else {
                            stack.push(Frame::Lazy {
                                inst: pc,
                                at: low,
                                reach,
                            });
                            position = low;
                            pc += 1;
                        }
                    } else {
                        let available = (position..reach)
                            .take_while(|&at| single.accepts(self.input[at]))
                            .count();
                        if available < *min {
                            ok = false;
                        } else {
                            stack.push(Frame::Many {
                                pc: pc + 1,
                                low: position + min,
                                high: position + available,
                            });
                            ok = false;
                        }
                    }
                }
                Inst::Start => {
                    ok = position == 0;
                    pc += 1;
                }
                Inst::End => {
                    ok = position == self.input.len();
                    pc += 1;
                }
                Inst::WordBoundary => {
                    let before = position > 0 && is_word(self.input[position - 1]);
                    let after = self.input.get(position).is_some_and(|&c| is_word(c));
                    ok = before != after;
                    pc += 1;
                }
                Inst::Split(first, second) => {
                    stack.push(Frame::Branch(*second, position));
                    pc = *first;
                }
                Inst::Jump(target) => pc = *target,
                Inst::Save(slot) | Inst::Mark(slot) => {
                    stack.push(Frame::Restore(*slot, slots[*slot]));
                    slots[*slot] = position;
                    pc += 1;
                }
                Inst::Progress(slot) => {
                    ok = slots[*slot] != position;
                    pc += 1;
                }
                Inst::Look {
                    body,
                    ahead,
                    negated,
                } => {
                    let before = stack.len();
                    let hit = if *ahead {
                        self.exec(body, position, slots, stack).is_some()
                    } else {
                        position > 0
                            && self.exec(body, position - 1, slots, stack) == Some(position)
                    };
                    if !hit || *negated {
                        while stack.len() > before {
                            if let Some(Frame::Restore(slot, value)) = stack.pop() {
                                slots[slot] = value;
                            }
                        }
                    }
                    if hit {
                        if *negated {
                            ok = false;
                        } else {
                            let mut kept = before;
                            for index in before..stack.len() {
                                if matches!(stack[index], Frame::Restore(..)) {
                                    stack.swap(kept, index);
                                    kept += 1;
                                }
                            }
                            stack.truncate(kept);
                            pc += 1;
                        }
                    } else if *negated {
                        pc += 1;
                    } else {
                        ok = false;
                    }
                }
                Inst::Backreference(group) => {
                    let (first, last) = (slots[2 * group], slots[2 * group + 1]);
                    if first == NONE || last == NONE {
                        pc += 1;
                    } else {
                        let length = last - first;
                        if position + length <= self.input.len()
                            && self.input[first..last] == self.input[position..position + length]
                        {
                            pc += 1;
                            position += length;
                        } else {
                            ok = false;
                        }
                    }
                }
            }
            while !ok {
                if stack.len() == base {
                    return None;
                }
                match stack.pop().expect("a frame above the base") {
                    Frame::Restore(slot, value) => slots[slot] = value,
                    Frame::Branch(target, at) => {
                        pc = target;
                        position = at;
                        ok = true;
                    }
                    Frame::Many {
                        pc: target,
                        low,
                        high,
                    } => {
                        pc = target;
                        position = high;
                        ok = true;
                        if low < high {
                            stack.push(Frame::Many {
                                pc: target,
                                low,
                                high: high - 1,
                            });
                        }
                    }
                    Frame::Lazy { inst, at, reach } => {
                        let Inst::Many { single, .. } = &program[inst] else {
                            unreachable!()
                        };
                        if at < reach && single.accepts(self.input[at]) {
                            pc = inst + 1;
                            position = at + 1;
                            ok = true;
                            stack.push(Frame::Lazy {
                                inst,
                                at: at + 1,
                                reach,
                            });
                        }
                    }
                }
            }
        }
    }
}

struct Parser {
    pattern: Vec<char>,
    index: usize,
    groups: usize,
    names: Vec<(String, usize)>,
}

impl Parser {
    fn peek(&self) -> Option<char> {
        self.pattern.get(self.index).copied()
    }

    fn take(&mut self) -> char {
        let character = self.pattern[self.index];
        self.index += 1;
        character
    }

    fn eat(&mut self, expected: char) -> bool {
        let found = self.peek() == Some(expected);
        if found {
            self.index += 1;
        }
        found
    }

    fn until(&mut self, end: char) -> String {
        let mut text = String::new();
        loop {
            let character = self.take();
            if character == end {
                return text;
            }
            text.push(character);
        }
    }

    fn number(&mut self) -> usize {
        let mut value = 0;
        while let Some(digit) = self.peek().and_then(|c| c.to_digit(10)) {
            value = value * 10 + digit as usize;
            self.index += 1;
        }
        value
    }

    fn alternation(&mut self) -> Node {
        let mut alternatives = vec![self.sequence()];
        while self.eat('|') {
            alternatives.push(self.sequence());
        }
        if alternatives.len() == 1 {
            alternatives.remove(0)
        } else {
            Node::Alternation(alternatives)
        }
    }

    fn sequence(&mut self) -> Node {
        let mut nodes = Vec::new();
        while !matches!(self.peek(), None | Some('|') | Some(')')) {
            let atom = self.atom();
            nodes.push(self.quantified(atom));
        }
        Node::Sequence(nodes)
    }

    fn quantified(&mut self, atom: Node) -> Node {
        let (min, max) = match self.peek() {
            Some('*') => {
                self.index += 1;
                (0, usize::MAX)
            }
            Some('+') => {
                self.index += 1;
                (1, usize::MAX)
            }
            Some('?') => {
                self.index += 1;
                (0, 1)
            }
            Some('{') => {
                self.index += 1;
                let min = self.number();
                let max = if self.eat(',') {
                    if self.peek() == Some('}') {
                        usize::MAX
                    } else {
                        self.number()
                    }
                } else {
                    min
                };
                assert!(self.eat('}'), "unclosed bound");
                (min, max)
            }
            _ => return atom,
        };
        let lazy = self.eat('?');
        Node::Repeat {
            node: Box::new(atom),
            min,
            max,
            lazy,
        }
    }

    fn atom(&mut self) -> Node {
        match self.take() {
            '(' => self.group(),
            '[' => self.class(),
            '.' => Node::Class(Class {
                items: ['\n', '\r', '\u{2028}', '\u{2029}']
                    .map(|c| Item::Range(c, c))
                    .into(),
                negated: true,
            }),
            '^' => Node::Start,
            '$' => Node::End,
            '\\' => self.escape(),
            character => Node::Character(character),
        }
    }

    fn group(&mut self) -> Node {
        let kind = if self.eat('?') {
            match self.take() {
                ':' => None,
                '=' => Some((true, false)),
                '!' => Some((true, true)),
                _ => {
                    if self.eat('!') {
                        Some((false, true))
                    } else if self.eat('=') {
                        Some((false, false))
                    } else {
                        let name = self.until('>');
                        self.groups += 1;
                        self.names.push((name, self.groups));
                        return self.capture(self.groups);
                    }
                }
            }
        } else {
            self.groups += 1;
            return self.capture(self.groups);
        };
        let inner = self.alternation();
        assert!(self.eat(')'), "unclosed group");
        match kind {
            None => inner,
            Some((ahead, negated)) => Node::Look {
                node: Box::new(inner),
                ahead,
                negated,
            },
        }
    }

    fn capture(&mut self, index: usize) -> Node {
        let inner = self.alternation();
        assert!(self.eat(')'), "unclosed group");
        Node::Group(Box::new(inner), index)
    }

    fn class(&mut self) -> Node {
        let negated = self.eat('^');
        let mut items = Vec::new();
        while !self.eat(']') {
            let first = match self.take() {
                '\\' => match self.class_escape() {
                    Ok(character) => character,
                    Err(item) => {
                        items.push(item);
                        continue;
                    }
                },
                character => character,
            };
            let mut last = first;
            if self.peek() == Some('-') && self.pattern.get(self.index + 1) != Some(&']') {
                self.index += 1;
                last = match self.take() {
                    '\\' => self.class_escape().unwrap_or(first),
                    character => character,
                };
            }
            items.push(Item::Range(first, last));
        }
        Node::Class(Class { items, negated })
    }

    fn class_escape(&mut self) -> Result<char, Item> {
        match self.take() {
            's' => Err(Item::Space),
            'S' => Err(Item::NotSpace),
            'w' => Err(Item::Word),
            'd' => Err(Item::Digit),
            'p' => {
                self.index += 1;
                self.until('}');
                Err(Item::PunctuationOrSymbol)
            }
            'n' => Ok('\n'),
            't' => Ok('\t'),
            'x' => Ok(self.hexadecimal()),
            character => Ok(character),
        }
    }

    fn hexadecimal(&mut self) -> char {
        let digits: String = (0..2).map(|_| self.take()).collect();
        char::from(u8::from_str_radix(&digits, 16).unwrap())
    }

    fn escape(&mut self) -> Node {
        let class = |item| {
            Node::Class(Class {
                items: vec![item],
                negated: false,
            })
        };
        match self.take() {
            'b' => Node::WordBoundary,
            'k' => {
                self.index += 1;
                let name = self.until('>');
                let index = self
                    .names
                    .iter()
                    .find(|(known, _)| *known == name)
                    .unwrap()
                    .1;
                Node::Backreference(index)
            }
            digit @ '1'..='9' => Node::Backreference(digit.to_digit(10).unwrap() as usize),
            _ => {
                self.index -= 1;
                match self.class_escape() {
                    Ok(character) => Node::Character(character),
                    Err(item) => class(item),
                }
            }
        }
    }
}
