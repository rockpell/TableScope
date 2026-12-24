//! Development-only HTTP bridge so the frontend can run in a normal browser against the real
//! backend. Not part of the application bundle.

use axum::{Json, Router, extract::State, http::StatusCode, routing::post};
use tablescope_lib::core::App;
use serde::Deserialize;
use serde_json::Value;
use std::sync::Arc;
use tower_http::cors::{Any, CorsLayer};

#[derive(Deserialize)]
struct Call {
    cmd: String,
    #[serde(default)]
    args: Value,
}

async fn rpc(State(app): State<Arc<App>>, Json(call): Json<Call>) -> (StatusCode, Json<Value>) {
    match app.dispatch(&call.cmd, call.args).await {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (StatusCode::BAD_REQUEST, Json(serde_json::to_value(e).unwrap_or(Value::Null))),
    }
}

#[tokio::main]
async fn main() {
    let app = Arc::new(App::new().expect("failed to open the data directory"));
    let cors = CorsLayer::new()
        .allow_origin("http://localhost:1420".parse::<axum::http::HeaderValue>().unwrap())
        .allow_methods(Any)
        .allow_headers(Any);
    let router = Router::new().route("/rpc", post(rpc)).layer(cors).with_state(app);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:1430").await.expect("failed to bind 127.0.0.1:1430");
    eprintln!("Dev bridge listening: addr=127.0.0.1:1430");
    axum::serve(listener, router).await.unwrap();
}
