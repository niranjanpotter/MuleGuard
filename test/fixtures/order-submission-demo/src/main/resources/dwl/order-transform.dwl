%dw 2.0
output application/json
---
{
  orderId: payload.orderId default "",
  customerId: payload.customer.id default "GUEST",
  correlationId: vars.correlationId default "",
  submittedAt: now() as String { format: "yyyy-MM-dd'T'HH:mm:ss'Z'" },
  totalAmount: (payload.totalAmount as Number default 0)
}
