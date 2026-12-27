import { expect, it } from "vitest";
import {contactDisplayName, contactDetailsSchema, profileFields} from "../src/lib/contact-details";

const contact = {id:"ff452b-1",source:"messenger",name:"Messenger contact"};
it("preserves manual and confirmed names even after a profile refresh",()=>{
  expect(contactDisplayName({...contact,name:"May",messenger_name:"Page name"})).toBe("May");
  expect(contactDisplayName({...contact,messenger_name:"Alice"})).toBe("Alice");
  expect(contactDisplayName(contact)).toBe("Messenger user · FF452B");
});
it("accepts optional profile fields and restricts images to Meta CDN hosts",()=>{
  expect(profileFields({})).toBeNull();
  expect(profileFields({first_name:"Sam",last_name:"Li",profile_pic:"https://fbcdn.net.invalid/photo"}))
    .toEqual({name:"Sam Li",pic:null});
  expect(profileFields({name:"Chen",profile_pic:"https://scontent.fbcdn.net/p.png"})?.pic)
    .toBe("https://scontent.fbcdn.net/p.png");
});
it("validates editable fields and rejects changes to the Messenger identity",()=>{
  expect(contactDetailsSchema.safeParse({tags:["Local"],birthday:"1995-02-29"}).success).toBe(false);
  expect(contactDetailsSchema.safeParse({external_id:"123"}).success).toBe(false);
  expect(contactDetailsSchema.safeParse({email:null,phone:null,birthday:"2000-02-29"}).success).toBe(true);
});
