use super::characters::{is_punctuation_or_symbol, is_space, is_word};

type Spans = Vec<Option<(usize, usize)>>;
type Next<'next> = &'next mut dyn FnMut(usize, &mut Spans) -> bool;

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
    fn accepts(&self, character: char) -> Option<bool> {
        match self {
            Node::Character(expected) => Some(*expected == character),
            Node::Class(class) => Some(class.matches(character)),
            _ => None,
        }
    }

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

pub struct Regex {
    root: Node,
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
        Regex {
            root,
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
        for start in from..=last {
            let mut spans: Spans = vec![None; self.groups + 1];
            let mut end = None;
            let found = matcher.run(&self.root, start, &mut spans, &mut |position, _| {
                end = Some(position);
                true
            });
            if found {
                spans[0] = Some((start, end?));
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
    fn run(&self, node: &Node, position: usize, spans: &mut Spans, next: Next) -> bool {
        match node {
            Node::Character(expected) => {
                self.input.get(position) == Some(expected) && next(position + 1, spans)
            }
            Node::Class(class) => {
                self.input
                    .get(position)
                    .is_some_and(|&character| class.matches(character))
                    && next(position + 1, spans)
            }
            Node::Start => position == 0 && next(position, spans),
            Node::End => position == self.input.len() && next(position, spans),
            Node::WordBoundary => {
                let before = position > 0 && is_word(self.input[position - 1]);
                let after = self.input.get(position).is_some_and(|&c| is_word(c));
                before != after && next(position, spans)
            }
            Node::Sequence(nodes) => self.sequence(nodes, position, spans, next),
            Node::Alternation(nodes) => {
                for alternative in nodes {
                    if self.run(alternative, position, spans, next) {
                        return true;
                    }
                }
                false
            }
            Node::Group(inner, index) => self.run(inner, position, spans, &mut |end, spans| {
                let saved = spans[*index];
                spans[*index] = Some((position, end));
                if next(end, spans) {
                    return true;
                }
                spans[*index] = saved;
                false
            }),
            Node::Repeat {
                node,
                min,
                max,
                lazy,
            } => {
                if matches!(**node, Node::Character(_) | Node::Class(_)) {
                    let reach = self.input.len().min(position.saturating_add(*max));
                    let available = (position..reach)
                        .take_while(|&at| node.accepts(self.input[at]) == Some(true))
                        .count();
                    if available < *min {
                        return false;
                    }
                    let mut counts: Box<dyn Iterator<Item = usize>> = if *lazy {
                        Box::new(*min..=available)
                    } else {
                        Box::new((*min..=available).rev())
                    };
                    return counts.any(|count| next(position + count, spans));
                }
                self.repeat(node, (*min, *max, *lazy), 0, position, spans, next)
            }
            Node::Look {
                node,
                ahead,
                negated,
            } => {
                let mut probe = spans.clone();
                let hit = if *ahead {
                    self.run(node, position, &mut probe, &mut |_, _| true)
                } else {
                    (0..=position).rev().any(|start| {
                        self.run(node, start, &mut probe, &mut |end, _| end == position)
                    })
                };
                if hit == *negated {
                    return false;
                }
                if hit {
                    *spans = probe;
                }
                next(position, spans)
            }
            Node::Backreference(index) => match spans[*index] {
                Some((start, end)) => {
                    let length = end - start;
                    position + length <= self.input.len()
                        && self.input[start..end] == self.input[position..position + length]
                        && next(position + length, spans)
                }
                None => next(position, spans),
            },
        }
    }

    fn sequence(&self, nodes: &[Node], position: usize, spans: &mut Spans, next: Next) -> bool {
        match nodes.split_first() {
            None => next(position, spans),
            Some((first, rest)) => self.run(first, position, spans, &mut |end, spans| {
                self.sequence(rest, end, spans, next)
            }),
        }
    }

    fn repeat(
        &self,
        node: &Node,
        bounds: (usize, usize, bool),
        count: usize,
        position: usize,
        spans: &mut Spans,
        next: Next,
    ) -> bool {
        let (min, max, lazy) = bounds;
        if lazy && count >= min && next(position, spans) {
            return true;
        }
        if count < max
            && self.run(node, position, spans, &mut |end, spans| {
                if end == position && count >= min {
                    return false;
                }
                self.repeat(node, bounds, count + 1, end, spans, next)
            })
        {
            return true;
        }
        !lazy && count >= min && next(position, spans)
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
