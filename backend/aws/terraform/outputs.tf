output "api_base" {
  description = "Set this as apiBase in each game's www/src/accounts.config.js."
  value       = "${trimsuffix(aws_lambda_function_url.accounts.function_url, "/")}/v1"
}

output "table_name" {
  value = aws_dynamodb_table.accounts.name
}

output "store_secret_arn" {
  description = "Put the store credentials JSON here (see README)."
  value       = aws_secretsmanager_secret.store.arn
}
