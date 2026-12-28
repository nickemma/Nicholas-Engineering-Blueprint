# 01 From SQL to a plan

## The problem

~~~sql
SELECT t.country, sum(e.units) FROM events e JOIN tenants t ON e.tenant = t.tenant
WHERE e.kind = 'sort' GROUP BY t.country ORDER BY 2 DESC LIMIT 3
~~~

SQL says *what* you want, and hides the order of the work. `SELECT` stands first, and runs nearly last. `2` means a column of the result. And is `country` a column, or a mistake? Before anything can run, somebody has to turn this sentence into steps, and refuse the sentences that make no sense.

## The mental model

- **A plan is a tree of steps.** The leaves read tables. Each step takes rows from below and gives rows to the one above. The answer comes out at the top.
- The steps run in this order: `FROM` and `JOIN`, `WHERE`, `GROUP BY`, `HAVING`, `SELECT`, `ORDER BY`, `LIMIT`. If you've ever wondered why `WHERE` can't use `count(*)`: the count doesn't exist yet.
- **Names are for people.** In the plan, a column is a number: its place in the rows that come from below. Looking up names happens once, here, and so do all error messages about them.
- **`GROUP BY` changes the world.** Above it, the old columns are gone. There are only the keys and the totals. That's why `SELECT kind, units ... GROUP BY kind` is an error.

## The pattern

Text → tree of words → plan. Check everything while you still know the names. What runs later has no questions left.

## Build it

### Step 1. The steps

Seven kinds of steps are enough for a lot of SQL. Create `engine/src/plan.rs`:

<!-- file: engine/src/plan.rs -->
~~~rust
//! What a query has to do, as a tree. Nothing in here reads data.
use colfile::bytes::bad;
use colfile::column::{Type, Value};
use std::fmt;
use std::io::Result;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Bool, // stored as 0 and 1 in a column of integers
    Int,
    Float,
    Text,
}

impl Kind {
    pub fn stored(self) -> Type {
        match self {
            Kind::Bool | Kind::Int => Type::Int,
            Kind::Float => Type::Float,
            Kind::Text => Type::Text,
        }
    }
}

/// A column of a table or of a result.
#[derive(Clone, Debug, PartialEq)]
pub struct Field {
    pub table: String,
    pub name: String,
    pub kind: Kind,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Op {
    Add, Sub, Mul, Div, Rem,
    Eq, Ne, Lt, Le, Gt, Ge,
    And, Or,
}

/// Something to calculate from one row. Columns are numbers: names are only for people.
#[derive(Clone, Debug, PartialEq)]
pub enum Expr {
    Column(usize),
    Const(Value),
    Binary(Box<Expr>, Op, Box<Expr>),
    Not(Box<Expr>),
    IsNull(Box<Expr>),
    ToFloat(Box<Expr>),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Func {
    Count, Sum, Min, Max, Avg,
}

/// Something to calculate from all rows of a group. count(*) has no argument.
#[derive(Clone, Debug, PartialEq)]
pub struct Call {
    pub func: Func,
    pub arg: Option<Expr>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct By {
    pub expr: Expr,
    pub descending: bool, // unknown values always come last
}

#[derive(Clone, Debug, PartialEq)]
pub enum Plan {
    /// `columns` are places in the file. `keep` counts them as 0, 1, 2 in the order of this list.
    Scan { table: String, columns: Vec<usize>, fields: Vec<Field>, keep: Option<Expr> },
    Filter { input: Box<Plan>, keep: Expr },
    Project { input: Box<Plan>, exprs: Vec<Expr>, names: Vec<String> },
    /// Pairs of rows for which all `on` are equal: left's expression and right's. With `outer`, every left row comes at least once.
    Join { left: Box<Plan>, right: Box<Plan>, on: Vec<(Expr, Expr)>, outer: bool },
    /// The keys, and then the calls. Without keys there's exactly one group, even if there are no rows.
    Group { input: Box<Plan>, keys: Vec<Expr>, calls: Vec<Call> },
    Sort { input: Box<Plan>, by: Vec<By> },
    Limit { input: Box<Plan>, rows: usize },
}

impl Expr {
    pub fn binary(left: Expr, op: Op, right: Expr) -> Expr {
        Expr::Binary(Box::new(left), op, Box::new(right))
    }

    /// What kind of value comes out, or why this makes no sense.
    pub fn kind(&self, fields: &[Field]) -> Result<Kind> {
        Ok(match self {
            Expr::Column(i) => fields[*i].kind,
            Expr::Const(Value::Int(_)) => Kind::Int,
            Expr::Const(Value::Float(_)) => Kind::Float,
            Expr::Const(Value::Text(_)) => Kind::Text,
            Expr::Const(Value::Null) => return Err(bad("NULL has no type here")),
            Expr::ToFloat(_) => Kind::Float,
            Expr::IsNull(inner) => inner.kind(fields).map(|_| Kind::Bool)?,
            Expr::Not(inner) => match inner.kind(fields)? {
                Kind::Bool => Kind::Bool,
                other => return Err(bad(format!("NOT needs a condition, not {other:?}"))),
            },
            Expr::Binary(left, op, right) => {
                let (left, right) = (left.kind(fields)?, right.kind(fields)?);
                match (op, left, right) {
                    (Op::And | Op::Or, Kind::Bool, Kind::Bool) => Kind::Bool,
                    (Op::Eq | Op::Ne | Op::Lt | Op::Le | Op::Gt | Op::Ge, a, b) if a == b => Kind::Bool,
                    (Op::Div, Kind::Float, Kind::Float) => Kind::Float,
                    (Op::Rem, Kind::Int, Kind::Int) => Kind::Int,
                    (Op::Add | Op::Sub | Op::Mul, a, b) if a == b && matches!(a, Kind::Int | Kind::Float) => a,
                    _ => return Err(bad(format!("can't calculate {left:?} {op} {right:?}"))),
                }
            }
        })
    }

    /// Replaces every column by what `with` says.
    pub fn columns(self, with: &impl Fn(usize) -> Expr) -> Expr {
        let inside = |e: Box<Expr>| Box::new(e.columns(with));
        match self {
            Expr::Column(i) => with(i),
            Expr::Const(value) => Expr::Const(value),
            Expr::Binary(left, op, right) => Expr::Binary(inside(left), op, inside(right)),
            Expr::Not(inner) => Expr::Not(inside(inner)),
            Expr::IsNull(inner) => Expr::IsNull(inside(inner)),
            Expr::ToFloat(inner) => Expr::ToFloat(inside(inner)),
        }
    }

    /// Whether the condition holds for every column in here.
    pub fn uses_only(&self, fine: &impl Fn(usize) -> bool) -> bool {
        match self {
            Expr::Column(i) => fine(*i),
            Expr::Const(_) => true,
            Expr::Binary(left, _, right) => left.uses_only(fine) && right.uses_only(fine),
            Expr::Not(inner) | Expr::IsNull(inner) | Expr::ToFloat(inner) => inner.uses_only(fine),
        }
    }
}

impl Call {
    pub fn kind(&self, fields: &[Field]) -> Result<Kind> {
        let arg = self.arg.as_ref().map(|arg| arg.kind(fields)).transpose()?;
        match (self.func, arg) {
            (Func::Count, _) => Ok(Kind::Int),
            (Func::Avg, Some(Kind::Int | Kind::Float)) => Ok(Kind::Float),
            (Func::Sum, Some(kind @ (Kind::Int | Kind::Float))) | (Func::Min | Func::Max, Some(kind)) => Ok(kind),
            (func, arg) => Err(bad(format!("no {func:?} for {arg:?}"))),
        }
    }
}

impl Plan {
    /// The columns that come out.
    pub fn fields(&self) -> Vec<Field> {
        let new = |name: String, kind: Result<Kind>| Field { table: String::new(), name, kind: kind.expect("the planner has checked all kinds") };
        match self {
            Plan::Scan { fields, .. } => fields.clone(),
            Plan::Filter { input, .. } | Plan::Sort { input, .. } | Plan::Limit { input, .. } => input.fields(),
            Plan::Project { input, exprs, names } => {
                let fields = input.fields();
                exprs.iter().zip(names).map(|(expr, name)| new(name.clone(), expr.kind(&fields))).collect()
            }
            Plan::Join { left, right, .. } => [left.fields(), right.fields()].concat(),
            Plan::Group { input, keys, calls } => {
                let fields = input.fields();
                let keys = keys.iter().map(|key| match key {
                    Expr::Column(i) => fields[*i].clone(),
                    key => new(Named(key, &fields).to_string(), key.kind(&fields)),
                });
                keys.chain(calls.iter().map(|call| new(NamedCall(call, &fields).to_string(), call.kind(&fields)))).collect()
            }
        }
    }

    pub fn inputs(&self) -> Vec<&Plan> {
        match self {
            Plan::Scan { .. } => vec![],
            Plan::Join { left, right, .. } => vec![left, right],
            Plan::Filter { input, .. } | Plan::Project { input, .. } | Plan::Group { input, .. } | Plan::Sort { input, .. } | Plan::Limit { input, .. } => vec![input],
        }
    }

    /// One line about this step, without its inputs.
    pub fn line(&self) -> String {
        let list = |items: Vec<String>| items.join(", ");
        match self {
            Plan::Scan { table, fields, keep, .. } => {
                let keep = keep.as_ref().map(|keep| format!(" where {}", Named(keep, fields))).unwrap_or_default();
                format!("Scan {table} [{}]{keep}", list(fields.iter().map(|f| f.name.clone()).collect()))
            }
            Plan::Filter { input, keep } => format!("Filter {}", Named(keep, &input.fields())),
            Plan::Project { input, exprs, .. } => format!("Project {}", list(exprs.iter().map(|e| Named(e, &input.fields()).to_string()).collect())),
            Plan::Join { left, right, on, outer } => {
                let (left, right) = (left.fields(), right.fields());
                let on = on.iter().map(|(l, r)| format!("{} = {}", Named(l, &left), Named(r, &right))).collect();
                format!("{} on {}", if *outer { "Left join" } else { "Join" }, list(on))
            }
            Plan::Group { input, keys, calls } => {
                let fields = input.fields();
                format!("Group by [{}] {}", list(keys.iter().map(|k| Named(k, &fields).to_string()).collect()), list(calls.iter().map(|c| NamedCall(c, &fields).to_string()).collect()))
            }
            Plan::Sort { input, by } => format!("Sort by {}", list(by.iter().map(|by| format!("{}{}", Named(&by.expr, &input.fields()), if by.descending { " desc" } else { "" })).collect())),
            Plan::Limit { rows, .. } => format!("Limit {rows}"),
        }
    }
}

/// The plan as a tree, the last step first.
impl fmt::Display for Plan {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        fn show(plan: &Plan, depth: usize, f: &mut fmt::Formatter) -> fmt::Result {
            writeln!(f, "{}{}", "  ".repeat(depth), plan.line())?;
            plan.inputs().into_iter().try_for_each(|input| show(input, depth + 1, f))
        }
        show(self, 0, f)
    }
}

impl fmt::Display for Op {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        let all = ["+", "-", "*", "/", "%", "=", "<>", "<", "<=", ">", ">=", "and", "or"];
        f.write_str(all[*self as usize])
    }
}

/// An expression with the names of its columns.
pub struct Named<'a>(pub &'a Expr, pub &'a [Field]);
pub struct NamedCall<'a>(pub &'a Call, pub &'a [Field]);

impl fmt::Display for Named<'_> {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        let inside = |e| Named(e, self.1);
        match self.0 {
            Expr::Column(i) if self.1[*i].table.is_empty() => f.write_str(&self.1[*i].name),
            Expr::Column(i) => write!(f, "{}.{}", self.1[*i].table, self.1[*i].name),
            Expr::Const(Value::Null) => f.write_str("null"),
            Expr::Const(Value::Int(v)) => write!(f, "{v}"),
            Expr::Const(Value::Float(v)) => write!(f, "{v:?}"),
            Expr::Const(Value::Text(v)) => write!(f, "'{v}'"),
            Expr::Binary(left, op, right) => write!(f, "({} {op} {})", inside(left), inside(right)),
            Expr::Not(inner) => write!(f, "not {}", inside(inner)),
            Expr::IsNull(inner) => write!(f, "{} is null", inside(inner)),
            Expr::ToFloat(inner) => write!(f, "float({})", inside(inner)),
        }
    }
}

impl fmt::Display for NamedCall<'_> {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        let func = format!("{:?}", self.0.func).to_lowercase();
        match &self.0.arg {
            None => write!(f, "{func}(*)"),
            Some(arg) => write!(f, "{func}({})", Named(arg, self.1)),
        }
    }
}
~~~

- **`Kind` and `Type`.** The file knows three types. A condition gives true or false, so the engine has one kind more, and stores it as 0 and 1.
- **`columns` and `uses_only`** look at the columns inside an expression. They seem small, but every rule in lesson 06 is made of them.
- **`Join`** only knows pairs of equal expressions. Everything else in an `ON` becomes a filter.
- Half of the file prints plans. You'll read more plans than you'll write.

### Step 2. The tables

<!-- file: engine/src/catalog.rs -->
~~~rust
//! Which tables there are. A table is a .col file, or a directory of them.
use crate::plan::{Field, Kind};
use colfile::bytes::bad;
use colfile::column::Type;
use colfile::file::Reader;
use std::collections::BTreeMap;
use std::fs::File;
use std::io::Result;
use std::path::Path;
use std::sync::Arc;

pub struct Table {
    pub files: Vec<Reader>,
}

#[derive(Default)]
pub struct Catalog {
    tables: BTreeMap<String, Arc<Table>>,
}

impl Catalog {
    pub fn open(directory: &Path) -> Result<Catalog> {
        let mut catalog = Catalog::default();
        for entry in std::fs::read_dir(directory)? {
            let path = entry?.path();
            let name = path.file_stem().unwrap_or_default().to_string_lossy().to_lowercase();
            let is_col = |path: &Path| path.extension().is_some_and(|e| e == "col");
            let open = |path: &Path| Reader::open(File::open(path)?).map_err(|e| bad(format!("{}: {e}", path.display())));
            if is_col(&path) {
                catalog.add(&name, vec![open(&path)?])?;
            } else if path.is_dir() {
                let mut files: Vec<_> = std::fs::read_dir(&path)?.map(|entry| Ok(entry?.path())).collect::<Result<_>>()?;
                files.retain(|path| is_col(path));
                files.sort();
                if !files.is_empty() {
                    catalog.add(&name, files.iter().map(|path| open(path)).collect::<Result<_>>()?)?;
                }
            }
        }
        Ok(catalog)
    }

    pub fn add(&mut self, name: &str, files: Vec<Reader>) -> Result<()> {
        if files.iter().any(|file| file.footer.schema != files[0].footer.schema) {
            return Err(bad(format!("the files of {name} have different columns")));
        }
        self.tables.insert(name.to_string(), Arc::new(Table { files }));
        Ok(())
    }

    pub fn table(&self, name: &str) -> Result<Arc<Table>> {
        let known = || self.tables.keys().cloned().collect::<Vec<_>>().join(", ");
        self.tables.get(name).cloned().ok_or_else(|| bad(format!("no table {name}. There are: {}", known())))
    }
}

impl Table {
    pub fn fields(&self, called: &str) -> Vec<Field> {
        let kind = |t: Type| match t {
            Type::Int => Kind::Int,
            Type::Float => Kind::Float,
            Type::Text => Kind::Text,
        };
        self.files[0].footer.schema.iter().map(|(name, t)| Field { table: called.to_string(), name: name.clone(), kind: kind(*t) }).collect()
    }
}
~~~

A table may be a whole directory of files. You'll need that when tables grow over time.

### Step 3. The planner

We don't write the parser ourselves. [`sqlparser`](https://docs.rs/sqlparser) turns text into a tree of words. That's a craft of its own, with little to learn about data. What the words *mean* is up to you.

<!-- edit: engine/Cargo.toml -->
~~~toml
colfile = { path = "../colfile" }
~~~
~~~toml
colfile = { path = "../colfile" }
sqlparser = "0.64"
~~~

This is where SQL gets its meaning. Read it from top to bottom along the seven steps:

<!-- file: engine/src/sql.rs -->
~~~rust
//! From SQL to a plan. The parser is somebody else's. What the words mean is decided here.
use crate::catalog::Catalog;
use crate::plan::{By, Call, Expr, Field, Func, Kind, Op, Plan};
use colfile::bytes::bad;
use colfile::column::Value;
use sqlparser::ast::{self, BinaryOperator, Expr as Ast, SelectItem, SetExpr, UnaryOperator};
use sqlparser::dialect::GenericDialect;
use sqlparser::parser::Parser;
use std::io::Result;

fn no<T>(what: impl std::fmt::Display) -> Result<T> {
    Err(bad(format!("not supported: {what}")))
}

pub fn plan(sql: &str, catalog: &Catalog) -> Result<Plan> {
    let mut statements = Parser::parse_sql(&GenericDialect {}, sql).map_err(|e| bad(e.to_string()))?;
    let query = match (statements.pop(), statements.is_empty()) {
        (Some(ast::Statement::Query(query)), true) => query,
        _ => return no("anything but one SELECT"),
    };
    let SetExpr::Select(select) = &*query.body else { return no(query.body) };
    if query.with.is_some() || select.qualify.is_some() || !select.named_window.is_empty() {
        return no("WITH, QUALIFY and WINDOW");
    }

    // FROM and WHERE
    let mut tables = select.from.iter().map(|from| joins(from, catalog));
    let mut plan = tables.next().unwrap_or_else(|| no("a SELECT without FROM"))?;
    for right in tables {
        plan = Plan::Join { left: Box::new(plan), right: Box::new(right?), on: vec![], outer: false };
    }
    if let Some(condition) = &select.selection {
        let keep = Scope::new(&plan.fields()).condition(condition)?;
        plan = Plan::Filter { input: Box::new(plan), keep };
    }

    // SELECT: * becomes all columns, and each item gets a name
    let fields = plan.fields();
    let mut items: Vec<(Ast, String)> = vec![];
    for item in select.projection.clone() {
        match item {
            SelectItem::UnnamedExpr(expr) => {
                let name = if let Ast::CompoundIdentifier(parts) = &expr { parts.last().unwrap().value.clone() } else { expr.to_string() };
                items.push((expr, name));
            }
            SelectItem::ExprWithAlias { expr, alias } => items.push((expr, alias.value)),
            SelectItem::Wildcard(_) => items.extend(fields.iter().map(|f| (Ast::CompoundIdentifier(vec![f.table.as_str().into(), f.name.as_str().into()]), f.name.clone()))),
            other => return no(other),
        }
    }
    // GROUP BY and ORDER BY may mean an item by its name or its number.
    let meant = |ast: &Ast| match ast {
        Ast::Identifier(name) => items.iter().find(|(_, n)| n.eq_ignore_ascii_case(&name.value)).map_or(ast.clone(), |(item, _)| item.clone()),
        Ast::Value(v) => v.to_string().parse::<usize>().ok().and_then(|n| items.get(n.wrapping_sub(1))).map_or(ast.clone(), |(item, _)| item.clone()),
        _ => ast.clone(),
    };

    // GROUP BY. From here on, columns are places in what Plan::Group gives out.
    let ast::GroupByExpr::Expressions(by, _) = &select.group_by else { return no("GROUP BY ALL") };
    let mut scope = Scope::new(&fields);
    let keys = by.iter().map(|key| scope.expr(key).or_else(|_| scope.expr(&meant(key)))).collect::<Result<Vec<_>>>()?;
    let calls = |ast: &Ast| format!("{ast}").contains('('); // cheap, and too many are harmless
    if !keys.is_empty() || select.having.is_some() || items.iter().any(|(item, _)| calls(item) && Scope::new(&fields).expr(item).is_err()) {
        scope.group = Some((keys, vec![]));
    }
    let mut exprs = items.iter().map(|(item, _)| scope.expr(item)).collect::<Result<Vec<_>>>()?;
    let having = select.having.as_ref().map(|having| scope.expr(having)).transpose()?;

    // ORDER BY. What isn't in the result is calculated as well, and dropped at the end.
    let (wanted, mut order) = (exprs.len(), vec![]);
    if let Some(ast::OrderBy { kind: ast::OrderByKind::Expressions(by), .. }) = &query.order_by {
        for by in by {
            if by.options.nulls_first == Some(true) {
                return no("NULLS FIRST");
            }
            let expr = scope.expr(&meant(&by.expr))?;
            let place = exprs.iter().position(|e| *e == expr).unwrap_or_else(|| { exprs.push(expr); exprs.len() - 1 });
            order.push(By { expr: Expr::Column(place), descending: matches!(by.options.sort, Some(ast::OrderBySort::Desc)) });
        }
    }

    if let Some((keys, calls)) = scope.group {
        calls.iter().try_for_each(|call| call.kind(&fields).map(drop))?;
        plan = Plan::Group { input: Box::new(plan), keys, calls };
    }
    let fields = plan.fields();
    if let Some(keep) = having {
        if keep.kind(&fields)? != Kind::Bool {
            return Err(bad("HAVING needs a condition"));
        }
        plan = Plan::Filter { input: Box::new(plan), keep };
    }
    exprs.iter().try_for_each(|expr| expr.kind(&fields).map(drop))?;
    let names = |n: usize| (0..n).map(|i| items.get(i).map_or(format!("order{i}"), |(_, name)| name.clone())).collect();
    let hidden = exprs.len() > wanted;
    plan = Plan::Project { input: Box::new(plan), names: names(exprs.len()), exprs };
    match &select.distinct {
        None | Some(ast::Distinct::All) => {}
        Some(ast::Distinct::Distinct) if !hidden => plan = Plan::Group { input: Box::new(plan), keys: (0..wanted).map(Expr::Column).collect(), calls: vec![] },
        Some(other) => return no(other),
    }
    if !order.is_empty() {
        plan = Plan::Sort { input: Box::new(plan), by: order };
    }
    match query.limit_clause {
        None => {}
        Some(ast::LimitClause::LimitOffset { limit: Some(limit), offset: None, .. }) => {
            let rows = limit.to_string().parse().map_err(|_| bad("LIMIT needs a number"))?;
            plan = Plan::Limit { input: Box::new(plan), rows };
        }
        Some(other) => return no(other),
    }
    if hidden {
        plan = Plan::Project { input: Box::new(plan), exprs: (0..wanted).map(Expr::Column).collect(), names: names(wanted) };
    }
    Ok(plan)
}

fn table(factor: &ast::TableFactor, catalog: &Catalog) -> Result<Plan> {
    let ast::TableFactor::Table { name, alias, .. } = factor else { return no(factor) };
    let table = name.to_string().to_lowercase();
    let called = alias.as_ref().map_or(table.clone(), |alias| alias.name.value.to_lowercase());
    let fields = catalog.table(&table)?.fields(&called);
    Ok(Plan::Scan { table, columns: (0..fields.len()).collect(), fields, keep: None })
}

fn joins(from: &ast::TableWithJoins, catalog: &Catalog) -> Result<Plan> {
    let mut plan = table(&from.relation, catalog)?;
    for join in &from.joins {
        let (outer, constraint) = match &join.join_operator {
            ast::JoinOperator::Join(on) | ast::JoinOperator::Inner(on) => (false, on),
            ast::JoinOperator::Left(on) | ast::JoinOperator::LeftOuter(on) => (true, on),
            other => return no(format!("{other:?}")),
        };
        let ast::JoinConstraint::On(condition) = constraint else { return no("a join without ON") };
        let mut right = table(&join.relation, catalog)?;
        let (split, fields) = (plan.fields().len(), [plan.fields(), right.fields()].concat());
        let (mut on, mut rest) = (vec![], vec![]);
        for part in split_and(Scope::new(&fields).condition(condition)?) {
            match pair(&part, split) {
                Some(pair) => on.push(pair),
                None => rest.push(part),
            }
        }
        // A condition about the right side alone may be checked before the join. For an outer join, any other place is wrong.
        let (only_right, rest): (Vec<_>, Vec<_>) = rest.into_iter().partition(|e| e.uses_only(&|i| i >= split));
        if let Some(keep) = join_and(only_right.into_iter().map(|e| e.columns(&|i| Expr::Column(i - split)))) {
            right = Plan::Filter { input: Box::new(right), keep };
        }
        if outer && !rest.is_empty() {
            return no("a LEFT JOIN with a condition about the left side in its ON");
        }
        plan = Plan::Join { left: Box::new(plan), right: Box::new(right), on, outer };
        if let Some(keep) = join_and(rest) {
            plan = Plan::Filter { input: Box::new(plan), keep };
        }
    }
    Ok(plan)
}

/// `a and b and c` as a list.
pub fn split_and(condition: Expr) -> Vec<Expr> {
    match condition {
        Expr::Binary(left, Op::And, right) => [split_and(*left), split_and(*right)].concat(),
        other => vec![other],
    }
}

pub fn join_and(conditions: impl IntoIterator<Item = Expr>) -> Option<Expr> {
    conditions.into_iter().reduce(|all, next| Expr::binary(all, Op::And, next))
}

/// If this says that something from the left side equals something from the right: both, each counted from its own first column.
pub fn pair(condition: &Expr, split: usize) -> Option<(Expr, Expr)> {
    let Expr::Binary(a, Op::Eq, b) = condition else { return None };
    let constant = |e: &Expr| e.uses_only(&|_| false);
    let left = |e: &Expr| !constant(e) && e.uses_only(&|i| i < split);
    let right = |e: &Expr| !constant(e) && e.uses_only(&|i| i >= split);
    let (a, b) = if left(a) && right(b) { (a, b) } else if left(b) && right(a) { (b, a) } else { return None };
    Some(((**a).clone(), (**b).clone().columns(&|i| Expr::Column(i - split))))
}

/// Which names may be used, and whether we're behind a GROUP BY.
struct Scope<'a> {
    fields: &'a [Field],
    group: Option<(Vec<Expr>, Vec<Call>)>,
}

impl Scope<'_> {
    fn new(fields: &[Field]) -> Scope<'_> {
        Scope { fields, group: None }
    }

    fn condition(&mut self, ast: &Ast) -> Result<Expr> {
        let expr = self.expr(ast)?;
        if expr.kind(self.fields)? == Kind::Bool { Ok(expr) } else { Err(bad(format!("{ast} isn't a condition"))) }
    }

    fn column(&self, table: Option<&str>, name: &str) -> Result<Expr> {
        let same = |a: &str, b: &str| a.eq_ignore_ascii_case(b);
        let mut found = self.fields.iter().enumerate().filter(|(_, f)| same(&f.name, name) && table.is_none_or(|t| same(t, &f.table)));
        match (found.next(), found.next()) {
            (Some((i, _)), None) => Ok(Expr::Column(i)),
            (None, _) => Err(bad(format!("no column {name}"))),
            _ => Err(bad(format!("{name} could be a column of more than one table"))),
        }
    }

    fn expr(&mut self, ast: &Ast) -> Result<Expr> {
        if let Some((keys, _)) = &self.group {
            // Behind GROUP BY, a key is a finished column.
            let key = Scope::new(self.fields).expr(ast).ok().and_then(|expr| keys.iter().position(|key| *key == expr));
            if let Some(key) = key {
                return Ok(Expr::Column(key));
            }
        }
        match ast {
            Ast::Nested(inner) => self.expr(inner),
            Ast::Identifier(_) | Ast::CompoundIdentifier(_) if self.group.is_some() => Err(bad(format!("{ast} must be in GROUP BY or in a function like sum()"))),
            Ast::Identifier(name) => self.column(None, &name.value),
            Ast::CompoundIdentifier(parts) if parts.len() == 2 => self.column(Some(&parts[0].value), &parts[1].value),
            Ast::Value(value) => match &value.value {
                ast::Value::Number(digits, _) => match digits.parse() {
                    Ok(whole) => Ok(Expr::Const(Value::Int(whole))),
                    Err(_) => digits.parse().map(|v| Expr::Const(Value::Float(v))).map_err(|_| bad(format!("{digits} isn't a number"))),
                },
                ast::Value::SingleQuotedString(text) => Ok(Expr::Const(Value::Text(text.clone()))),
                other => no(format!("the value {other}")),
            },
            Ast::UnaryOp { op: UnaryOperator::Not, expr } => Ok(Expr::Not(Box::new(self.expr(expr)?))),
            Ast::UnaryOp { op: UnaryOperator::Minus, expr } => match self.expr(expr)? {
                Expr::Const(Value::Int(v)) => Ok(Expr::Const(Value::Int(-v))),
                Expr::Const(Value::Float(v)) => Ok(Expr::Const(Value::Float(-v))),
                other => self.binary(Expr::Const(Value::Int(0)), Op::Sub, other),
            },
            Ast::IsNull(inner) => Ok(Expr::IsNull(Box::new(self.expr(inner)?))),
            Ast::IsNotNull(inner) => Ok(Expr::Not(Box::new(Expr::IsNull(Box::new(self.expr(inner)?))))),
            Ast::Between { expr, negated, low, high } => {
                let (value, low, high) = (self.expr(expr)?, self.expr(low)?, self.expr(high)?);
                let (from, to) = (self.binary(value.clone(), Op::Ge, low)?, self.binary(value, Op::Le, high)?);
                let inside = Expr::binary(from, Op::And, to);
                Ok(if *negated { Expr::Not(Box::new(inside)) } else { inside })
            }
            Ast::In { expr, target: ast::InTarget::List(list), negated, .. } => {
                let value = self.expr(expr)?;
                let each = list.iter().map(|item| { let item = self.expr(item)?; self.binary(value.clone(), Op::Eq, item) }).collect::<Result<Vec<_>>>()?;
                let any = each.into_iter().reduce(|all, next| Expr::binary(all, Op::Or, next)).ok_or_else(|| bad("an empty list"))?;
                Ok(if *negated { Expr::Not(Box::new(any)) } else { any })
            }
            Ast::BinaryOp { left, op, right } => {
                let op = match op {
                    BinaryOperator::Plus => Op::Add,
                    BinaryOperator::Minus => Op::Sub,
                    BinaryOperator::Multiply => Op::Mul,
                    BinaryOperator::Divide => Op::Div,
                    BinaryOperator::Modulo => Op::Rem,
                    BinaryOperator::Eq => Op::Eq,
                    BinaryOperator::NotEq => Op::Ne,
                    BinaryOperator::Lt => Op::Lt,
                    BinaryOperator::LtEq => Op::Le,
                    BinaryOperator::Gt => Op::Gt,
                    BinaryOperator::GtEq => Op::Ge,
                    BinaryOperator::And => Op::And,
                    BinaryOperator::Or => Op::Or,
                    other => return no(other),
                };
                let (left, right) = (self.expr(left)?, self.expr(right)?);
                self.binary(left, op, right)
            }
            Ast::Function(function) => self.call(function),
            other => no(other),
        }
    }

    /// If one side is a float, the other must become one. A division always gives a float.
    fn binary(&self, left: Expr, op: Op, right: Expr) -> Result<Expr> {
        let kind = |e: &Expr| match &self.group {
            None => e.kind(self.fields),
            Some((keys, calls)) => {
                let behind: Vec<Field> = keys.iter().map(|k| k.kind(self.fields)).chain(calls.iter().map(|c| c.kind(self.fields)))
                    .map(|kind| Ok(Field { table: String::new(), name: String::new(), kind: kind? })).collect::<Result<_>>()?;
                e.kind(&behind)
            }
        };
        let float = |e: Expr, kind: Kind| if kind == Kind::Int { Expr::ToFloat(Box::new(e)) } else { e };
        let (l, r) = (kind(&left)?, kind(&right)?);
        let expr = if op == Op::Div || (l == Kind::Float) != (r == Kind::Float) { Expr::binary(float(left, l), op, float(right, r)) } else { Expr::binary(left, op, right) };
        kind(&expr)?;
        Ok(expr)
    }

    fn call(&mut self, function: &ast::Function) -> Result<Expr> {
        let func = match function.name.to_string().to_lowercase().as_str() {
            "count" => Func::Count,
            "sum" => Func::Sum,
            "min" => Func::Min,
            "max" => Func::Max,
            "avg" => Func::Avg,
            other => return no(format!("the function {other}")),
        };
        let ast::FunctionArguments::List(list) = &function.args else { return no(function) };
        if list.duplicate_treatment.is_some() || function.over.is_some() || function.filter.is_some() {
            return no(function);
        }
        let arg = match &list.args[..] {
            [ast::FunctionArg::Unnamed(ast::FunctionArgExpr::Wildcard)] if func == Func::Count => None,
            [ast::FunctionArg::Unnamed(ast::FunctionArgExpr::Expr(arg))] => Some(Scope::new(self.fields).expr(arg)?),
            _ => return no(function),
        };
        let Some((keys, calls)) = &mut self.group else { return Err(bad(format!("{function} can't be used here"))) };
        let call = Call { func, arg };
        call.kind(self.fields)?;
        let place = calls.iter().position(|c| *c == call).unwrap_or_else(|| { calls.push(call); calls.len() - 1 });
        Ok(Expr::Column(keys.len() + place))
    }
}
~~~

The hard part is `Scope::expr` behind a `GROUP BY`. It goes through the expression from the outside in. Is this whole piece one of the keys? Then it's a finished column. Is it `sum(...)`? Then note the call, and take its place in the result. Is it a bare column? Then it's an error, with the name in it.

Two decisions that you should know about:

- **`7 / 2` is 3.5**, as in DuckDB. In Postgres it's 3. SQL engines don't agree on everything, and a planner has to choose.
- **What we can't do, we refuse**, by name. An engine that ignores a word that it doesn't know gives wrong answers with a good conscience.

<!-- edit: engine/src/lib.rs -->
~~~rust
//! A small query engine for .col files.
~~~
~~~rust
//! A small query engine for .col files.
pub mod catalog;
pub mod plan;
pub mod sql;
~~~

<!-- file: engine/src/main.rs -->
~~~rust
//! engine DIRECTORY SQL: answers a question about the .col files in a directory.
use colfile::bytes::bad;
use engine::catalog::Catalog;
use engine::sql;
use std::io::Result;
use std::path::Path;

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let words: Vec<&str> = args.iter().map(String::as_str).filter(|a| !a.starts_with("--")).collect();
    let [directory, question] = words[..] else { return Err(bad("usage: engine DIRECTORY SQL")) };
    print!("{}", sql::plan(question, &Catalog::open(Path::new(directory))?)?);
    Ok(())
}
~~~

Now look at some plans. Say what you expect before each one:

<!-- run: cargo build -q --release && target/release/engine data/tiny "SELECT t.country, sum(e.units) FROM events e JOIN tenants t ON e.tenant = t.tenant WHERE e.kind = 'sort' GROUP BY t.country ORDER BY 2 DESC LIMIT 3" && target/release/engine data/tiny "SELECT job FROM events ORDER BY happened" && target/release/engine data/tiny "SELECT kind, sum(units) / count(*) FROM events GROUP BY kind HAVING count(*) > 100" -->

~~~bash
cargo build -q --release
target/release/engine data/tiny "SELECT t.country, sum(e.units) FROM events e JOIN tenants t ON e.tenant = t.tenant WHERE e.kind = 'sort' GROUP BY t.country ORDER BY 2 DESC LIMIT 3"
target/release/engine data/tiny "SELECT job FROM events ORDER BY happened"
target/release/engine data/tiny "SELECT kind, sum(units) / count(*) FROM events GROUP BY kind HAVING count(*) > 100"
~~~

~~~text
$ cargo build -q --release
$ target/release/engine data/tiny "SELECT t.country, sum(e.units) FROM events e JOIN tenants t ON e.tenant = t.tenant WHERE e.kind = 'sort' GROUP BY t.country ORDER BY 2 DESC LIMIT 3"
Limit 3
  Sort by sum(e.units) desc
    Project t.country, sum(e.units)
      Group by [t.country] sum(e.units)
        Filter (e.kind = 'sort')
          Join on e.tenant = t.tenant
            Scan events [job, tenant, kind, type, happened, units]
            Scan tenants [tenant, country, seats]
$ target/release/engine data/tiny "SELECT job FROM events ORDER BY happened"
Project job
  Sort by order1
    Project events.job, events.happened
      Scan events [job, tenant, kind, type, happened, units]
$ target/release/engine data/tiny "SELECT kind, sum(units) / count(*) FROM events GROUP BY kind HAVING count(*) > 100"
Project events.kind, (float(sum(events.units)) / float(count(*)))
  Filter (count(*) > 100)
    Group by [events.kind] sum(events.units), count(*)
      Scan events [job, tenant, kind, type, happened, units]
~~~

- In the first plan, the join takes *all* events, and the filter comes after it. That's what the sentence says. It's also a waste, and you'll fix it in lesson 06.
- In the second, `happened` isn't in the result, but the sort needs it. So it's calculated, used, and dropped by one more `Project`.
- In the third, count how often `count(*)` appears in the SQL, and how often in the `Group` step.

## Break it

A good planner is judged by what it refuses:

~~~bash
for sql in "SELECT kind, units FROM events GROUP BY kind" "SELECT tenant FROM events e JOIN tenants t ON e.tenant = t.tenant" \
  "SELECT job + kind FROM events" "SELECT sum(units) FROM events WHERE sum(units) > 5" "SELECT median(units) FROM events" \
  "SELECT e.job FROM events e LEFT JOIN tenants t ON e.tenant = t.tenant AND e.units > 5"; do
  target/release/engine data/tiny "$sql" 2>&1 | sed 's/.*error: "//; s/" }$//'
done
~~~

~~~text
$ for sql in "SELECT kind, units FROM events GROUP BY kind" "SELECT tenant FROM events e JOIN tenants t ON e.tenant = t.tenant" \
  "SELECT job + kind FROM events" "SELECT sum(units) FROM events WHERE sum(units) > 5" "SELECT median(units) FROM events" \
  "SELECT e.job FROM events e LEFT JOIN tenants t ON e.tenant = t.tenant AND e.units > 5"; do
  target/release/engine data/tiny "$sql" 2>&1 | sed 's/.*error: "//; s/" }$//'
done
units must be in GROUP BY or in a function like sum()
tenant could be a column of more than one table
can't calculate Int + Text
sum(units) can't be used here
not supported: the function median
not supported: a LEFT JOIN with a condition about the left side in its ON
~~~

<!-- run: ! target/release/engine data/tiny "SELECT kind, units FROM events GROUP BY kind" && ! target/release/engine data/tiny "SELECT job + kind FROM events" -->

The last one is allowed in SQL, and it's a trap, so it's worth a minute. In a `LEFT JOIN`, a condition in the `ON` doesn't remove left rows. It only decides who's a partner. Written into the `WHERE`, the same condition does remove rows. For a condition about the *right* side alone, we can filter the right table before the join, and that's what the planner does. For one about the left side, our `Join` has no place. So we refuse it, rather than put it where it means something else.

## Check it

<!-- run: target/release/engine data/tiny "SELECT e.job FROM events e LEFT JOIN tenants t ON e.tenant = t.tenant AND t.country = 'CA'" | grep -A2 'Left join' && target/release/engine data/tiny "SELECT DISTINCT kind FROM events" | head -1 -->

~~~bash
target/release/engine data/tiny "SELECT e.job FROM events e LEFT JOIN tenants t ON e.tenant = t.tenant AND t.country = 'CA'" | grep -A2 'Left join'
target/release/engine data/tiny "SELECT DISTINCT kind FROM events" | head -1
~~~

~~~text
$ target/release/engine data/tiny "SELECT e.job FROM events e LEFT JOIN tenants t ON e.tenant = t.tenant AND t.country = 'CA'" | grep -A2 'Left join'
  Left join on e.tenant = t.tenant
    Scan events [job, tenant, kind, type, happened, units]
    Filter (t.country = 'CA')
$ target/release/engine data/tiny "SELECT DISTINCT kind FROM events" | head -1
Group by [kind]
~~~

**Explain it:** In which order do the parts of a query run? Why are columns numbers in the plan? What does `DISTINCT` turn into, and why's that the same? Why can the filter on `t.country` go below the left join here, although it stood in the `ON`? What would change if it stood in the `WHERE`?

**Read.** Thomas Neumann's and Viktor Leis's [*A Critique of Modern SQL and a Proposal Towards a Simple and Expressive Query Language*](https://www.cidrdb.org/cidr2024/papers/p48-neumann.pdf) (2024), sections 1 and 2. Which of their complaints did you meet in `sql.rs`?

You have a plan that nobody runs yet. Lesson 02 runs it in the simplest way there is.
