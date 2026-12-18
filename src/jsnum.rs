use serde_json::{Number, Value};

const PLAIN_LOWER: f64 = 1e-6;
const PLAIN_UPPER: f64 = 1e21;

pub fn js_number(value: f64) -> Value {
    let size = value.abs();
    if value == 0.0 {
        return 0.into();
    }
    if (PLAIN_LOWER..PLAIN_UPPER).contains(&size) {
        return format!("{value}")
            .parse()
            .map_or(Value::Null, Value::Number);
    }
    Number::from_f64(value).map_or(Value::Null, Value::Number)
}

pub fn normalize_numbers(value: &Value) -> Value {
    match value {
        Value::Number(number) => number.as_f64().map_or(Value::Null, js_number),
        Value::Array(items) => Value::Array(items.iter().map(normalize_numbers).collect()),
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(key, item)| (key.clone(), normalize_numbers(item)))
                .collect(),
        ),
        other => other.clone(),
    }
}

pub fn to_fixed_1(value: f64) -> String {
    if !value.is_finite() {
        return match value {
            v if v.is_nan() => "NaN".to_string(),
            v if v > 0.0 => "Infinity".to_string(),
            _ => "-Infinity".to_string(),
        };
    }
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
