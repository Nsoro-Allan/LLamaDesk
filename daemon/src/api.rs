//! Shared HTTP error type. Errors are rendered in the OpenAI error shape so SDKs can parse them.
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::json;

pub struct ApiError {
    pub status: StatusCode,
    pub message: String,
}

impl ApiError {
    pub fn new(code: u16, msg: impl Into<String>) -> ApiError {
        ApiError {
            status: StatusCode::from_u16(code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            message: msg.into(),
        }
    }
    pub fn bad(msg: impl Into<String>) -> ApiError {
        ApiError::new(400, msg)
    }
    pub fn not_found(msg: impl Into<String>) -> ApiError {
        ApiError::new(404, msg)
    }
    pub fn internal(msg: impl Into<String>) -> ApiError {
        ApiError::new(500, msg)
    }
}

pub fn error_response(code: u16, msg: impl Into<String>) -> Response {
    ApiError::new(code, msg).into_response()
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let body = json!({ "error": { "message": self.message, "type": "llamadesk_error", "code": self.status.as_u16() } });
        (self.status, Json(body)).into_response()
    }
}

pub type ApiResult<T> = Result<Json<T>, ApiError>;
