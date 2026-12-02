/**
The attempt on which a failure to process a GitHub webhook delivery is
final. It is one more than the `max_retries` of the maintenance queue's
consumer in `wrangler.jsonc`, after which the queue moves the message to the
dead-letter queue.
*/
export const finalGithubWebhookDeliveryAttempt = 4;
