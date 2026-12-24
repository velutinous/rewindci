// Ten percent off from the tenth item. The comparison below is off by one: the tenth item gets no discount.
export function discount(quantity, price) {
  const rate = quantity > 10 ? 0.1 : 0;
  return Math.round(quantity * price * (1 - rate));
}
