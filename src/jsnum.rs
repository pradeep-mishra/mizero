use serde_json::{Number, Value};

const WHOLE_LIMIT: f64 = 9007199254740992.0;

pub fn js_number(value: f64) -> Value {
    if value.fract() == 0.0 && value.abs() < WHOLE_LIMIT {
        return Value::from(value as i64);
    }
    Number::from_f64(value).map_or(Value::Null, Value::Number)
}

pub fn to_fixed_1(value: f64) -> String {
    let sign = if value < 0.0 { "-" } else { "" };
    let exact = format!("{:.40}", value.abs());
    let (whole, fraction) = exact.split_once('.').unwrap_or((&exact, ""));
    let mut digits: Vec<u8> = whole.bytes().chain(fraction.bytes().take(1)).collect();
    if fraction
        .as_bytes()
        .get(1)
        .is_some_and(|digit| *digit >= b'5')
    {
        let mut at = digits.len();
        loop {
            if at == 0 {
                digits.insert(0, b'1');
                break;
            }
            at -= 1;
            if digits[at] == b'9' {
                digits[at] = b'0';
            } else {
                digits[at] += 1;
                break;
            }
        }
    }
    let split = digits.len() - 1;
    let text = String::from_utf8_lossy(&digits).into_owned();
    format!("{sign}{}.{}", &text[..split], &text[split..])
}

#[cfg(test)]
mod tests;
