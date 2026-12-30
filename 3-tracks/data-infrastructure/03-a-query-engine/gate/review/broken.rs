
// Added by the review lab's gate: with BROKEN=... in the environment, plans are damaged before your rules see them.
pub fn optimize(plan: Plan, catalog: &Catalog) -> Plan {
    let how = std::env::var("BROKEN").unwrap_or_default();
    optimize_yours(damaged(plan, &how), catalog)
}

fn damaged(plan: Plan, how: &str) -> Plan {
    let inside = |plan: Box<Plan>| Box::new(damaged(*plan, how));
    match plan {
        Plan::Limit { input, rows } if how == "order" => Plan::Limit { input: Box::new(cut(*input, rows, false)), rows },
        Plan::Filter { input, keep } => {
            let input = match *input {
                Plan::Join { left, right, on, outer: true } => {
                    let split = left.fields().len();
                    let wrong = how == "null" && null_on_right(&keep, split) || how == "or" && either(&keep, split);
                    Plan::Join { left, right, on, outer: !wrong }
                }
                other => damaged(other, how),
            };
            Plan::Filter { input: Box::new(input), keep }
        }
        Plan::Project { input, exprs, names } => Plan::Project { input: inside(input), exprs, names },
        Plan::Group { input, keys, calls } => Plan::Group { input: inside(input), keys, calls },
        Plan::Sort { input, by } => Plan::Sort { input: inside(input), by },
        Plan::Limit { input, rows } => Plan::Limit { input: inside(input), rows },
        other => other,
    }
}

fn cut(plan: Plan, rows: usize, sorted: bool) -> Plan {
    match plan {
        Plan::Project { input, exprs, names } => Plan::Project { input: Box::new(cut(*input, rows, sorted)), exprs, names },
        Plan::Sort { input, by } => Plan::Sort { input: Box::new(cut(*input, rows, true)), by },
        Plan::Join { left, right, on, outer: true } if sorted => Plan::Join { left: Box::new(Plan::Limit { input: left, rows }), right, on, outer: true },
        other => other,
    }
}

fn null_on_right(expr: &Expr, split: usize) -> bool {
    match expr {
        Expr::IsNull(inner) => !inner.uses_only(&|i| i < split),
        Expr::Binary(left, _, right) => null_on_right(left, split) || null_on_right(right, split),
        Expr::Not(inner) | Expr::ToFloat(inner) => null_on_right(inner, split),
        Expr::Column(_) | Expr::Const(_) => false,
    }
}

fn either(expr: &Expr, split: usize) -> bool {
    match expr {
        Expr::Binary(left, crate::plan::Op::Or, right) => {
            let is_left = |e: &Expr| e.uses_only(&|i| i < split);
            is_left(left) != is_left(right) || either(left, split) || either(right, split)
        }
        Expr::Binary(left, _, right) => either(left, split) || either(right, split),
        _ => false,
    }
}
